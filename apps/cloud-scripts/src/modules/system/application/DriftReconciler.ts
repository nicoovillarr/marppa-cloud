import { ResourceStatus } from '@marppa-cloud/db';
import { Injectable } from '@/decorators/Injectable';
import { Inject } from '@/decorators/Inject';
import { OnModuleDestroy, OnModuleInit } from '@/libs/Container';
import { LoggerService } from '@/shared/infrastructure/services/LoggerService';
import { PrismaService } from '@/shared/infrastructure/services/PrismaService';
import { WebSocketServer } from '@/shared/infrastructure/http/WebSocketServer';
import { HIVE_SERVICE_TOKEN, HiveService } from '@/worker/domain/services/HiveService';
import { NUCLEUS_SERVICE_TOKEN, NucleusService } from '@/nucleus/domain/services/NucleusService';
import { HostRestoreService } from './HostRestoreService';
import { EVENT_STATE_MACHINE, STABLE_STATUSES, TRANSITION_STATUSES } from '@marppa-cloud/api-types';

const SETTLED_STATES = STABLE_STATUSES as unknown as ResourceStatus[];

const STUCK_STATES = TRANSITION_STATUSES as unknown as ResourceStatus[];

/**
 * A row updated inside this window is likely mid-transition under a processor
 * that hasn't committed yet — comparing against the host now would race it.
 */
const UPDATE_GUARD_MS = 15_000;

const STUCK_GRACE_MS = 10 * 60 * 1000;

const COMMAND_EVENT_TYPES = Object.keys(EVENT_STATE_MACHINE);

@Injectable()
export class DriftReconciler implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private currentRun: Promise<void> = Promise.resolve();

  constructor(
    private readonly prisma: PrismaService,
    private readonly wsServer: WebSocketServer,
    private readonly logger: LoggerService,

    @Inject(HIVE_SERVICE_TOKEN)
    private readonly hiveService: HiveService,

    @Inject(NUCLEUS_SERVICE_TOKEN)
    private readonly nucleusService: NucleusService,

    private readonly hostRestore: HostRestoreService,
  ) {}

  private get intervalMs(): number {
    const configured = Number(process.env.DRIFT_CHECK_INTERVAL_MS);
    return Number.isFinite(configured) && configured > 0 ? configured : 30_000;
  }

  public onModuleInit(): void {
    const loop = async () => {
      await this.hostRestore.whenSettled();
      if (this.stopped) return;

      const started = Date.now();

      try {
        await this.reconcileWorkers();
        await this.reconcileAtoms();
        if (!this.stopped) await this.releaseStuckResources();
      } catch (err) {
        this.logger.error(`[DriftReconciler] Error: ${String(err)}`);
      }

      if (this.stopped) return;

      const elapsed = Date.now() - started;
      const remaining = this.intervalMs - elapsed;
      this.timer = setTimeout(run, remaining > 0 ? remaining : 0);
    };

    const run = () => {
      this.currentRun = loop().catch((err) =>
        this.logger.error(`[DriftReconciler] Loop crashed: ${String(err)}`),
      );
    };

    run();
    this.logger.info('[DriftReconciler] Started');
  }

  public async onModuleDestroy(): Promise<void> {
    this.stopped = true;

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    await this.currentRun;
  }

  private updatedBeforeGuard(): Date {
    return new Date(Date.now() - UPDATE_GUARD_MS);
  }

  private async reconcileWorkers(): Promise<void> {
    const [rows, running] = await Promise.all([
      this.prisma.worker.findMany({
        where: { status: { in: SETTLED_STATES }, updatedAt: { lt: this.updatedBeforeGuard() } },
        select: { id: true, status: true, ownerId: true },
      }),
      this.hiveService.getRunningWorkers(),
    ]);

    const runningSet = new Set(running);

    for (const worker of rows) {
      if (this.stopped) return;

      const isRunning = runningSet.has(worker.id);

      if (worker.status === ResourceStatus.ACTIVE && !isRunning) {
        this.logger.warn(`[DriftReconciler] Worker ${worker.id} is ACTIVE in DB but not running — marking INACTIVE`);
        await this.prisma.worker.update({
          where: { id: worker.id },
          data: { status: ResourceStatus.INACTIVE },
        });
        this.wsServer.sendWorkerMessage(worker, 'UPDATED', {
          status: ResourceStatus.INACTIVE,
          reason: 'DRIFT_DETECTED',
        });
        continue;
      }

      if (worker.status === ResourceStatus.INACTIVE && isRunning) {
        this.logger.warn(`[DriftReconciler] Worker ${worker.id} is INACTIVE in DB but running — enforcing stop`);
        await this.hiveService.forceStopWorker(worker.id);
      }
    }
  }

  private async reconcileAtoms(): Promise<void> {
    const [rows, running] = await Promise.all([
      this.prisma.atom.findMany({
        where: { status: { in: SETTLED_STATES }, updatedAt: { lt: this.updatedBeforeGuard() } },
        select: { id: true, status: true, ownerId: true },
      }),
      this.nucleusService.getRunningAtoms(),
    ]);

    const runningSet = new Set(running);

    for (const atom of rows) {
      if (this.stopped) return;

      const isRunning = runningSet.has(atom.id);

      if (atom.status === ResourceStatus.ACTIVE && !isRunning) {
        this.logger.warn(`[DriftReconciler] Atom ${atom.id} is ACTIVE in DB but not running — marking INACTIVE`);
        await this.prisma.atom.update({
          where: { id: atom.id },
          data: { status: ResourceStatus.INACTIVE },
        });
        this.wsServer.sendAtomMessage(atom, 'UPDATED', {
          status: ResourceStatus.INACTIVE,
          reason: 'DRIFT_DETECTED',
        });
        continue;
      }

      if (atom.status === ResourceStatus.INACTIVE && isRunning) {
        this.logger.warn(`[DriftReconciler] Atom ${atom.id} is INACTIVE in DB but running — enforcing stop`);
        await this.nucleusService.stopAtom(atom.id);
      }
    }
  }

  private async liveEventResourceKeys(): Promise<Set<string>> {
    const rows = await this.prisma.eventResource.findMany({
      where: {
        event: {
          processedAt: null,
          failedAt: null,
          type: { in: COMMAND_EVENT_TYPES },
        },
      },
      select: { resourceType: true, resourceId: true },
    });

    return new Set(rows.map((row) => `${row.resourceType}:${row.resourceId}`));
  }

  private async releaseStuck<
    T extends { id: string | number; status: ResourceStatus },
  >(
    resourceType: string,
    liveKeys: Set<string>,
    rows: T[],
    release: (row: T, status: ResourceStatus) => Promise<unknown>,
    broadcast?: (row: T, status: ResourceStatus) => void,
    settle: (row: T) => Promise<ResourceStatus> = async () => ResourceStatus.FAILED,
  ): Promise<void> {
    for (const row of rows) {
      if (liveKeys.has(`${resourceType}:${row.id}`)) continue;

      const status = await settle(row);

      this.logger.warn(
        `[DriftReconciler] ${resourceType} ${row.id} stuck in ${row.status} ` +
        `with no live event — releasing to ${status}`,
      );

      await release(row, status);
      broadcast?.(row, status);
    }
  }

  private async settledStatus(running: Promise<boolean>): Promise<ResourceStatus> {
    try {
      return (await running) ? ResourceStatus.ACTIVE : ResourceStatus.FAILED;
    } catch {
      return ResourceStatus.FAILED;
    }
  }

  private async releaseStuckResources(): Promise<void> {
    const liveKeys = await this.liveEventResourceKeys();
    const stuckBefore = new Date(Date.now() - STUCK_GRACE_MS);
    const stuckWhere = {
      status: { in: STUCK_STATES },
      updatedAt: { lt: stuckBefore },
    };
    const released = (status: ResourceStatus) => ({
      status,
      reason: 'STUCK_RELEASED',
    });

    await this.releaseStuck(
      'Worker',
      liveKeys,
      await this.prisma.worker.findMany({
        where: {
          status: { in: STUCK_STATES },
          OR: [
            { updatedAt: { lt: stuckBefore } },
            { updatedAt: null, createdAt: { lt: stuckBefore } },
          ],
        },
        select: { id: true, status: true, ownerId: true },
      }),
      (row, status) =>
        this.prisma.worker.update({ where: { id: row.id }, data: { status } }),
      (row, status) =>
        this.wsServer.sendWorkerMessage(row, 'UPDATED', released(status)),
      (row) => this.settledStatus(this.hiveService.isWorkerRunning(String(row.id))),
    );

    await this.releaseStuck(
      'WorkerDisk',
      liveKeys,
      await this.prisma.workerDisk.findMany({
        where: stuckWhere,
        select: { id: true, status: true, ownerId: true },
      }),
      (row, status) =>
        this.prisma.workerDisk.update({ where: { id: row.id }, data: { status } }),
      (row, status) =>
        this.wsServer.sendWorkerDiskMessage(row, 'UPDATED', released(status)),
    );

    await this.releaseStuck(
      'Atom',
      liveKeys,
      await this.prisma.atom.findMany({
        where: stuckWhere,
        select: { id: true, status: true, ownerId: true },
      }),
      (row, status) =>
        this.prisma.atom.update({ where: { id: row.id }, data: { status } }),
      (row, status) =>
        this.wsServer.sendAtomMessage(row, 'UPDATED', released(status)),
      (row) => this.settledStatus(this.nucleusService.isAtomRunning(String(row.id))),
    );

    await this.releaseStuck(
      'AtomVolume',
      liveKeys,
      await this.prisma.atomVolume.findMany({
        where: stuckWhere,
        select: { id: true, status: true, ownerId: true },
      }),
      (row, status) =>
        this.prisma.atomVolume.update({ where: { id: row.id }, data: { status } }),
      (row, status) =>
        this.wsServer.sendAtomVolumeMessage(row, 'UPDATED', released(status)),
    );

    await this.releaseStuck(
      'Zone',
      liveKeys,
      await this.prisma.zone.findMany({
        where: stuckWhere,
        select: { id: true, status: true, ownerId: true },
      }),
      (row, status) =>
        this.prisma.zone.update({ where: { id: row.id }, data: { status } }),
      (row, status) =>
        this.wsServer.sendZoneMessage(row, 'UPDATED', released(status)),
    );

    await this.releaseStuck(
      'Node',
      liveKeys,
      await this.prisma.node.findMany({
        where: stuckWhere,
        select: { id: true, status: true, zone: { select: { ownerId: true } } },
      }),
      (row, status) =>
        this.prisma.node.update({ where: { id: row.id }, data: { status } }),
      (row, status) =>
        this.wsServer.sendNodeMessage(
          { id: row.id, ownerId: row.zone.ownerId },
          'UPDATED',
          released(status),
        ),
    );

    await this.releaseStuck(
      'Portal',
      liveKeys,
      await this.prisma.portal.findMany({
        where: stuckWhere,
        select: { id: true, status: true, ownerId: true },
      }),
      (row, status) =>
        this.prisma.portal.update({ where: { id: row.id }, data: { status } }),
      (row, status) =>
        this.wsServer.sendPortalMessage(row, 'UPDATED', released(status)),
    );

    await this.releaseStuck(
      'Transponder',
      liveKeys,
      await this.prisma.transponder.findMany({
        where: stuckWhere,
        select: {
          id: true,
          status: true,
          portalId: true,
          portal: { select: { ownerId: true } },
        },
      }),
      (row, status) =>
        this.prisma.transponder.update({ where: { id: row.id }, data: { status } }),
      (row, status) =>
        this.wsServer.sendTransponderMessage(
          { id: row.id, portalId: row.portalId, ownerId: row.portal.ownerId },
          'UPDATED',
          released(status),
        ),
    );

    await this.releaseStuck(
      'Fiber',
      liveKeys,
      await this.prisma.fiber.findMany({
        where: stuckWhere,
        select: { id: true, status: true },
      }),
      (row, status) =>
        this.prisma.fiber.update({ where: { id: row.id }, data: { status } }),
    );
  }
}
