import { Injectable } from '@/decorators/Injectable';
import { Inject } from '@/decorators/Inject';
import { Command } from '@/libs/Command';
import { LoggerService } from '@/shared/infrastructure/services/LoggerService';
import { HIVE_SERVICE_TOKEN, HiveService } from '@/worker/domain/services/HiveService';
import { NUCLEUS_SERVICE_TOKEN, NucleusService } from '@/nucleus/domain/services/NucleusService';

const HOST_STATE_TIMEOUT_MS = 15_000;
const MANAGED_WORKER = /^w-[a-z0-9]+$/;

@Injectable()
export class HostShutdownService {
  constructor(
    private readonly logger: LoggerService,

    @Inject(HIVE_SERVICE_TOKEN)
    private readonly hiveService: HiveService,

    @Inject(NUCLEUS_SERVICE_TOKEN)
    private readonly nucleusService: NucleusService,
  ) {}

  public async isHostStopping(): Promise<boolean> {
    try {
      const state = await Command.runCommand('sudo', [
        'systemctl', 'show', '--property=SystemState', '--value',
      ], false, HOST_STATE_TIMEOUT_MS);
      this.logger.info(`[HostShutdown] Host state: ${state.trim()}`);
      return state.trim() === 'stopping';
    } catch (err) {
      this.logger.warn(`[HostShutdown] Could not read the host state: ${String(err)}`);
      return false;
    }
  }

  public async stopGuests(): Promise<void> {
    await this.stopAll(
      'worker',
      async () =>
        (await this.hiveService.getRunningWorkers()).filter((name) => MANAGED_WORKER.test(name)),
      (id) => this.hiveService.stopWorker(id),
    );
    await this.stopAll(
      'atom',
      () => this.nucleusService.getRunningAtoms(),
      (id) => this.nucleusService.haltAtom(id),
    );
  }

  private async stopAll(
    label: string,
    listRunning: () => Promise<string[]>,
    stop: (id: string) => Promise<void>,
  ): Promise<void> {
    try {
      const ids = await listRunning();
      this.logger.info(`[HostShutdown] Stopping ${ids.length} ${label}(s)`);

      const results = await Promise.allSettled(ids.map((id) => stop(id)));
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          this.logger.error(
            `[HostShutdown] Could not stop ${label} ${ids[index]}: ${String(result.reason)}`,
          );
        }
      });
    } catch (err) {
      this.logger.error(`[HostShutdown] Could not list running ${label}s: ${String(err)}`);
    }
  }
}
