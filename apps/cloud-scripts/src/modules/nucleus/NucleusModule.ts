import { Module } from '@/decorators/Module';
import { SharedModule } from '@/shared/SharedModule';
import { EventModule } from '@/event/EventModule';
import { AtomCreateProcessor } from './application/AtomCreateProcessor';
import { AtomLauncher } from './application/AtomLauncher';
import { AtomStartProcessor } from './application/AtomStartProcessor';
import { AtomTerminateProcessor } from './application/AtomTerminateProcessor';
import { AtomDeleteProcessor } from './application/AtomDeleteProcessor';
import { AtomVolumeCreateProcessor } from './application/AtomVolumeCreateProcessor';
import { AtomVolumeDeleteProcessor } from './application/AtomVolumeDeleteProcessor';
import { AtomVolumeResizeProcessor } from './application/AtomVolumeResizeProcessor';
import { AtomVolumeTransitionService } from './application/AtomVolumeTransitionService';
import { NUCLEUS_SERVICE_TOKEN } from './domain/services/NucleusService';
import { DockerNucleusService } from './infrastructure/DockerNucleusService';
import { StubNucleusService } from './infrastructure/StubNucleusService';
import { MeshModule } from '@/mesh/MeshModule';

const useStubs = process.env.USE_STUBS === 'true';

@Module({
  imports: [SharedModule, EventModule, MeshModule],
  providers: [
    AtomVolumeTransitionService,
    AtomLauncher,
    {
      provide: NUCLEUS_SERVICE_TOKEN,
      useClass: useStubs ? StubNucleusService : DockerNucleusService,
    },
  ],
  processors: [
    AtomCreateProcessor,
    AtomStartProcessor,
    AtomTerminateProcessor,
    AtomDeleteProcessor,
    AtomVolumeCreateProcessor,
    AtomVolumeDeleteProcessor,
    AtomVolumeResizeProcessor,
  ],
  exports: [NUCLEUS_SERVICE_TOKEN, AtomLauncher],
})
export class NucleusModule {}
