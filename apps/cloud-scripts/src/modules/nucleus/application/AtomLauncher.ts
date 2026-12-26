import { EventType, ResourceStatus } from '@marppa-cloud/db';
import type { Prisma } from '@marppa-cloud/db';
import { rootOnlyCapabilities } from '@marppa-cloud/shared';
import { Injectable } from '@/decorators/Injectable';
import { Inject } from '@/decorators/Inject';
import { AbortError } from '@/event/domain/errors/AbortError';
import { PrismaService } from '@/shared/infrastructure/services/PrismaService';
import { NUCLEUS_SERVICE_TOKEN, NucleusService } from '../domain/services/NucleusService';

export const atomLaunchInclude = {
  image: true,
  envVars: true,
  volumes: { where: { status: { not: ResourceStatus.DELETED } } },
  node: { include: { zone: true } },
} satisfies Prisma.AtomInclude;

export type LaunchableAtom = Prisma.AtomGetPayload<{
  include: typeof atomLaunchInclude;
}>;

@Injectable()
export class AtomLauncher {
  constructor(
    private readonly prisma: PrismaService,

    @Inject(NUCLEUS_SERVICE_TOKEN)
    private readonly nucleusService: NucleusService,
  ) {}

  public async assertLaunchable(atom: LaunchableAtom): Promise<void> {
    this.assertNodeReady(atom);
    this.assertEnvironmentComplete(atom);
    this.assertStateIsPersisted(atom);
    await this.assertCapabilitiesAllowed(atom);
  }

  public async launch(atom: LaunchableAtom): Promise<void> {
    const node = this.nodeOf(atom);

    await this.nucleusService.startAtom(
      atom.id,
      atom.name,
      { ...atom.image, tag: atom.tag },
      {
        zoneId: node.zoneId,
        cidr: node.zone.cidr,
        gateway: node.zone.gateway,
        ipAddress: node.ipAddress,
      },
      Object.fromEntries(atom.envVars.map((envVar) => [envVar.key, envVar.value])),
      atom,
      atom.volumes.flatMap((volume) =>
        volume.mountPoint == null
          ? []
          : [{
            id: volume.id,
            mountPoint: volume.mountPoint,
            hostPath: volume.hostPath,
          }],
      ),
    );
  }

  private nodeOf(atom: LaunchableAtom): NonNullable<LaunchableAtom['node']> {
    if (!atom.node) {
      throw new AbortError(
        `Atom ${atom.id} has no node assigned`,
        EventType.ATOM_START_FAILED,
      );
    }

    return atom.node;
  }

  private assertNodeReady(atom: LaunchableAtom): void {
    const node = this.nodeOf(atom);

    if (node.zone.status !== ResourceStatus.ACTIVE) {
      throw new Error(`Zone ${node.zoneId} is not ACTIVE for atom ${atom.id}`);
    }
  }

  private assertEnvironmentComplete(atom: LaunchableAtom): void {
    const missingEnvVars = atom.image.requiredEnvVars.filter(
      (key) => !atom.envVars.find((envVar) => envVar.key === key)?.value.trim(),
    );

    if (missingEnvVars.length) {
      throw new AbortError(
        `Atom ${atom.id} is missing required env vars for image "${atom.image.name}": ` +
        `${missingEnvVars.join(', ')}`,
        EventType.ATOM_START_FAILED,
      );
    }
  }

  private assertStateIsPersisted(atom: LaunchableAtom): void {
    const unbackedPaths = atom.image.dataPaths.filter(
      (path) => !atom.volumes.some((volume) => volume.mountPoint === path),
    );

    if (unbackedPaths.length) {
      throw new AbortError(
        `Atom ${atom.id} has no volume for ${unbackedPaths.join(', ')}, where ` +
        `image "${atom.image.name}" keeps its state — starting it would write ` +
        'into the container layer and lose the data on the next start',
        EventType.ATOM_START_FAILED,
      );
    }
  }

  private async assertCapabilitiesAllowed(atom: LaunchableAtom): Promise<void> {
    const rootOnly = rootOnlyCapabilities(atom.image.capabilities);
    if (!rootOnly.length) return;

    const owner = await this.prisma.company.findUnique({
      where: { id: atom.ownerId },
      select: { parentCompanyId: true },
    });
    const isRootCompany = !!owner && !owner.parentCompanyId;

    if (!isRootCompany) {
      throw new AbortError(
        `Atom ${atom.id} requests host capabilities (${rootOnly.join(', ')}) ` +
        `reserved for the root company, image "${atom.image.name}"`,
        EventType.ATOM_START_FAILED,
      );
    }
  }
}
