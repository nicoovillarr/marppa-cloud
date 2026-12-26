import { Module, forwardRef } from '@/decorators/Module';
import { SharedModule } from '@/shared/SharedModule';
import { EventModule } from '@/event/EventModule';
import { WorkerCreateProcessor } from './application/WorkerCreateProcessor';
import { WorkerUpdateSshKeysProcessor } from './application/WorkerUpdateSshKeysProcessor';
import { WorkerUpdateProcessor } from './application/WorkerUpdateProcessor';
import { WorkerResizeProcessor } from './application/WorkerResizeProcessor';
import { WorkerStartProcessor } from './application/WorkerStartProcessor';
import { WorkerTerminateProcessor } from './application/WorkerTerminateProcessor';
import { WorkerDeleteProcessor } from './application/WorkerDeleteProcessor';
import { WorkerImageCreateProcessor } from './application/WorkerImageCreateProcessor';
import { WorkerDiskTransitionService } from './application/WorkerDiskTransitionService';
import { WorkerLauncher } from './application/WorkerLauncher';
import { WorkerDiskCreateProcessor } from './application/WorkerDiskCreateProcessor';
import { WorkerDiskAttachProcessor } from './application/WorkerDiskAttachProcessor';
import { WorkerDiskDetachProcessor } from './application/WorkerDiskDetachProcessor';
import { WorkerDiskDeleteProcessor } from './application/WorkerDiskDeleteProcessor';
import { StubHiveService } from './infrastructure/StubHiveService';
import { HIVE_SERVICE_TOKEN } from './domain/services/HiveService';
import { LinuxHiveService } from './infrastructure/LinuxHiveService';
import { MeshModule } from '@/mesh/MeshModule';

const useStubs = process.env.USE_STUBS === 'true';

@Module({
  imports: [SharedModule, EventModule, forwardRef(() => MeshModule)],
  providers: [
    {
      provide: HIVE_SERVICE_TOKEN,
      useClass: useStubs ? StubHiveService : LinuxHiveService,
    },
    WorkerDiskTransitionService,
    WorkerLauncher,
  ],
  processors: [
    WorkerCreateProcessor,
    WorkerUpdateProcessor,
    WorkerResizeProcessor,
    WorkerUpdateSshKeysProcessor,
    WorkerStartProcessor,
    WorkerTerminateProcessor,
    WorkerDeleteProcessor,
    WorkerImageCreateProcessor,
    WorkerDiskCreateProcessor,
    WorkerDiskAttachProcessor,
    WorkerDiskDetachProcessor,
    WorkerDiskDeleteProcessor,
  ],
  exports: [HIVE_SERVICE_TOKEN, WorkerLauncher],
})
export class WorkerModule {}
