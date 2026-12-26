import { Injectable } from '@/decorators/Injectable';
import { Inject } from '@/decorators/Inject';
import { sleep } from '@/libs/sleep';
import { MESH_SERVICE_TOKEN, MeshService } from '@/mesh/domain/services/MeshService';
import { HIVE_SERVICE_TOKEN, HiveService } from '../domain/services/HiveService';

const VNET_TIMEOUT_MS = 30_000;
const VNET_POLL_MS = 2_000;

@Injectable()
export class WorkerLauncher {
  constructor(
    @Inject(HIVE_SERVICE_TOKEN)
    private readonly hiveService: HiveService,

    @Inject(MESH_SERVICE_TOKEN)
    private readonly meshService: MeshService,
  ) {}

  public async launch(workerId: string, zoneId: string): Promise<void> {
    await this.hiveService.startWorker(workerId);

    const vnet = await this.waitForVnet(workerId, zoneId);
    if (!vnet) throw new Error(`VNet not found for worker ID: ${workerId}`);

    await this.meshService.linkVnetToBridge(vnet, zoneId);
  }

  private async waitForVnet(
    workerId: string,
    zoneId: string,
  ): Promise<string | null> {
    const deadline = Date.now() + VNET_TIMEOUT_MS;

    for (;;) {
      const vnet = await this.hiveService.getWorkerVnet(workerId, zoneId);
      if (vnet) return vnet;
      if (Date.now() >= deadline) return null;

      await sleep(VNET_POLL_MS);
    }
  }
}
