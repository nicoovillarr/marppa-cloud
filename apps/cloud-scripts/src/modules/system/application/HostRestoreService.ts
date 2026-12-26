import { ResourceStatus } from '@marppa-cloud/db';
import { Injectable } from '@/decorators/Injectable';
import { Inject } from '@/decorators/Inject';
import { OnModuleDestroy, OnModuleInit } from '@/libs/Container';
import { sleep } from '@/libs/sleep';
import { AbortError } from '@/event/domain/errors/AbortError';
import { LoggerService } from '@/shared/infrastructure/services/LoggerService';
import { PrismaService } from '@/shared/infrastructure/services/PrismaService';
import { HIVE_SERVICE_TOKEN, HiveService } from '@/worker/domain/services/HiveService';
import { WorkerLauncher } from '@/worker/application/WorkerLauncher';
import { NUCLEUS_SERVICE_TOKEN, NucleusService } from '@/nucleus/domain/services/NucleusService';
import { AtomLauncher, atomLaunchInclude } from '@/nucleus/application/AtomLauncher';
import { MESH_SERVICE_TOKEN, MeshService } from '@/mesh/domain/services/MeshService';

const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 10_000;
const DEFAULT_WORKER_STAGGER_MS = 5_000;

@Injectable()
export class HostRestoreService implements OnModuleInit, OnModuleDestroy {
  private stopped = false;
  private markSettled: () => void = () => undefined;
  private readonly settled = new Promise<void>((resolve) => {
    this.markSettled = resolve;
  });

  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: LoggerService,

    @Inject(HIVE_SERVICE_TOKEN)
    private readonly hiveService: HiveService,

    @Inject(NUCLEUS_SERVICE_TOKEN)
    private readonly nucleusService: NucleusService,

    @Inject(MESH_SERVICE_TOKEN)
    private readonly meshService: MeshService,

    private readonly workerLauncher: WorkerLauncher,
    private readonly atomLauncher: AtomLauncher,
  ) {}

  public onModuleInit(): void {
    void this.run();
  }

  public async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    await this.settled;
  }

  public whenSettled(): Promise<void> {
    return this.settled;
  }

  private get retryDelayMs(): number {
    return this.configuredMs('HOST_RESTORE_RETRY_DELAY_MS', DEFAULT_RETRY_DELAY_MS);
  }

  private get workerStaggerMs(): number {
    return this.configuredMs('HOST_RESTORE_WORKER_STAGGER_MS', DEFAULT_WORKER_STAGGER_MS);
  }

  private configuredMs(name: string, fallback: number): number {
    const raw = process.env[name]?.trim();
    const configured = Number(raw);
    return raw && Number.isFinite(configured) && configured >= 0 ? configured : fallback;
  }

  private async run(): Promise<void> {
    try {
      await this.startDhcp();
      await this.untilListed('atoms', () => this.restoreAtoms());
      await this.untilListed('workers', () => this.restoreWorkers());
    } finally {
      this.markSettled();
    }
  }

  private async startDhcp(): Promise<void> {
    try {
      await this.withRetries(() => this.meshService.ensureDhcpRunning());
    } catch (err) {
      this.logger.error(`[HostRestore] Could not start zone DHCP: ${String(err)}`);
    }
  }

  private async untilListed(label: string, restore: () => Promise<void>): Promise<void> {
    while (!this.stopped) {
      try {
        await restore();
        return;
      } catch (err) {
        this.logger.error(`[HostRestore] Could not restore ${label}, retrying: ${String(err)}`);
        await sleep(this.retryDelayMs);
      }
    }
  }

  private async withRetries(action: () => Promise<void>): Promise<void> {
    for (let attempt = 1; !this.stopped; attempt += 1) {
      try {
        await action();
        return;
      } catch (err) {
        if (err instanceof AbortError || attempt >= MAX_ATTEMPTS) throw err;
        this.logger.warn(`[HostRestore] Attempt ${attempt} failed: ${String(err)}`);
        await sleep(this.retryDelayMs);
      }
    }
  }

  private async restoreAtoms(): Promise<void> {
    const [rows, running] = await Promise.all([
      this.prisma.atom.findMany({
        where: { status: ResourceStatus.ACTIVE },
        select: { id: true },
      }),
      this.nucleusService.getRunningAtoms(),
    ]);
    const runningSet = new Set(running);

    for (const atom of rows.filter(({ id }) => !runningSet.has(id))) {
      if (this.stopped) return;

      try {
        await this.withRetries(() => this.restoreAtom(atom.id));
      } catch (err) {
        this.logger.error(`[HostRestore] Atom ${atom.id} could not be restored: ${String(err)}`);
      }
    }
  }

  private async restoreAtom(id: string): Promise<void> {
    const atom = await this.prisma.atom.findFirst({
      where: { id, status: ResourceStatus.ACTIVE },
      include: atomLaunchInclude,
    });
    if (!atom) return;

    this.logger.log(`[HostRestore] Restoring atom ${id}`);
    await this.atomLauncher.assertLaunchable(atom);
    await this.atomLauncher.launch(atom);
  }

  private async restoreWorkers(): Promise<void> {
    const [rows, running] = await Promise.all([
      this.prisma.worker.findMany({
        where: { status: ResourceStatus.ACTIVE },
        select: { id: true },
      }),
      this.hiveService.getRunningWorkers(),
    ]);
    const runningSet = new Set(running);
    const pending = rows.filter(({ id }) => !runningSet.has(id));

    for (const [index, worker] of pending.entries()) {
      if (index > 0) await sleep(this.workerStaggerMs);
      if (this.stopped) return;

      try {
        await this.withRetries(() => this.restoreWorker(worker.id));
      } catch (err) {
        this.logger.error(`[HostRestore] Worker ${worker.id} could not be restored: ${String(err)}`);
      }
    }
  }

  private async restoreWorker(id: string): Promise<void> {
    const worker = await this.prisma.worker.findFirst({
      where: { id, status: ResourceStatus.ACTIVE },
      select: { node: { select: { zoneId: true } } },
    });
    if (!worker) return;
    if (!worker.node) throw new AbortError(`Worker ${id} has no node assigned`);

    this.logger.log(`[HostRestore] Restoring worker ${id}`);
    await this.workerLauncher.launch(id, worker.node.zoneId);
  }
}
