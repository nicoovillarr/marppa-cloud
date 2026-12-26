import { Module } from '@/decorators/Module';
import { SharedModule } from '@/shared/SharedModule';
import { EventModule } from '@/event/EventModule';
import { WorkerModule } from '@/worker/WorkerModule';
import { MeshModule } from '@/mesh/MeshModule';
import { NucleusModule } from '@/nucleus/NucleusModule';
import { OrbitModule } from '@/orbit/OrbitModule';
import { SystemResetProcessor } from './application/SystemResetProcessor';
import { SystemResetHardProcessor } from './application/SystemResetHardProcessor';
import { DeleteProcessor } from '@/system/application/DeleteProcessor';
import { HostPreflightService } from './infrastructure/services/HostPreflightService';
import { IPChecker } from './application/IPChecker';
import { DriftReconciler } from './application/DriftReconciler';
import { HostRestoreService } from './application/HostRestoreService';
import { HostShutdownService } from './application/HostShutdownService';
import { HostMetricsSampler } from './application/HostMetricsSampler';
import { HostMetricsProbe } from './infrastructure/services/HostMetricsProbe';
import { StorageMediaService } from './infrastructure/services/StorageMediaService';

@Module({
  imports: [
    SharedModule,
    EventModule,
    WorkerModule,
    MeshModule,
    NucleusModule,
    OrbitModule,
  ],
  providers: [
    DeleteProcessor,
    HostPreflightService,
    IPChecker,
    HostRestoreService,
    HostShutdownService,
    DriftReconciler,
    StorageMediaService,
    HostMetricsProbe,
    HostMetricsSampler,
  ],
  processors: [SystemResetProcessor, SystemResetHardProcessor],
  exports: [HostPreflightService, HostShutdownService],
})
export class SystemModule {}
