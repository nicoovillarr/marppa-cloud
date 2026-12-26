import { forbiddenCapabilities } from '@marppa-cloud/shared';
import fs from 'fs';
import os from 'os';
import path from 'path';

const fsPromises = fs.promises;
import { Command } from '@/libs/Command';
import { Injectable } from '@/decorators/Injectable';
import {
  NucleusService,
  type AtomEnvironment,
  type AtomImageSource,
  type AtomNetworkConfig,
  type AtomResourceSpecs,
  type AtomVolumeMount,
} from '../domain/services/NucleusService';
import { atomVolumeGroup, atomVolumeName } from '@/nucleus/domain/AtomVolumeGroup';

const ATOM_LABEL = 'marppa.atom';
const ZONE_LABEL = 'marppa.zone';

const SAFE_ATOM_ID = /^a-[a-z0-9]+$/;
const SAFE_ZONE_ID = /^z-[a-z0-9]+$/;
const SAFE_DNS_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_ENV_VALUE = /^[^\r\n\0]*$/;
const SAFE_REGISTRY = /^[a-z0-9.\-]+(:\d+)?$/;
const SAFE_REPOSITORY = /^[a-z0-9]+([._\-/][a-z0-9]+)*$/;
const SAFE_TAG = /^[\w][\w.\-]{0,127}$/;
const SAFE_DIGEST = /^sha256:[a-f0-9]{64}$/;
const SAFE_CAPABILITY = /^[A-Z_]+$/;
const SAFE_SYSCTL_KEY = /^[a-z0-9._]+$/;
const SAFE_SYSCTL_VALUE = /^[A-Za-z0-9._\-]+$/;
const SAFE_LIMIT = /^[0-9]+(\.[0-9]+)?[a-z]?$/;
const SAFE_COMMAND_TOKEN = /^[^\r\n\0]+$/;
const SAFE_MOUNT_POINT = /^\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

const SAFE_CERT_DOMAIN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

const ATOM_VOLUME_DATA_DIR = 'data';
const ATOM_STOP_TIMEOUT_SECONDS = 60;
const DEFAULT_CERT_ROOT = '/etc/marppa/certs';

/**
 * What is added back after dropping everything: the set an image needs to run
 * its entrypoint as root and step down to its own user. Notably absent from
 * Docker's default set are `NET_RAW` (raw sockets — the ARP spoofing and port
 * scanning primitive between atoms sharing a zone bridge), `MKNOD`, `SYS_CHROOT`
 * and `SETFCAP`.
 */
const BASELINE_CAPABILITIES = [
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'SETGID',
  'SETUID',
  'KILL',
];


/**
 * Every container is attached to its zone's bridge with its node's IP and no
 * published port. Traffic in and out is therefore governed exclusively by the
 * mesh's own nftables rules (masquerade per zone, DNAT per fiber) — which is
 * what keeps the Docker daemon out of `inet filter` / `ip nat` and away from
 * fail2ban's `inet f2b-table`. `-p` / `--publish` must never appear here.
 */
@Injectable()
export class DockerNucleusService extends NucleusService {
  public async ensureAtomImageExists(image: AtomImageSource): Promise<boolean> {
    const ref = this.imageRef(image);

    console.log(`Pulling atom image: ${ref}`);
    await this.docker(['pull', '--platform', `linux/${image.architecture}`, ref]);

    return true;
  }

  /**
   * Maps a Docker network onto the zone bridge the mesh already created. The
   * bridge pre-exists, so Docker adopts it instead of creating (and later
   * deleting) one, and masquerading is disabled because the zone's own
   * postrouting rules already do it — with the RFC1918 carve-outs this would
   * otherwise trample.
   */
  public async ensureZoneNetwork(net: AtomNetworkConfig): Promise<void> {
    await this.assertFirewallIsolation();

    const zoneId = this.assertZoneId(net.zoneId);

    if (await this.networkExists(zoneId)) {
      return;
    }

    console.log(`Creating docker network ${zoneId} on the existing zone bridge`);

    await this.docker([
      'network', 'create',
      '--driver', 'bridge',
      '--subnet', net.cidr,
      '--gateway', net.gateway,
      '--opt', `com.docker.network.bridge.name=${zoneId}`,
      '--opt', 'com.docker.network.bridge.enable_ip_masquerade=false',
      '--opt', 'com.docker.network.bridge.enable_icc=true',
      '--label', `${ZONE_LABEL}=${zoneId}`,
      zoneId,
    ]);
  }

  public async startAtom(
    id: string,
    name: string,
    image: AtomImageSource,
    net: AtomNetworkConfig,
    env: AtomEnvironment,
    specs: AtomResourceSpecs,
    volumes: AtomVolumeMount[],
  ): Promise<void> {
    const atomId = this.assertAtomId(id);
    const zoneId = this.assertZoneId(net.zoneId);
    const alias = this.assertDnsLabel(name);

    await this.ensureZoneNetwork(net);
    await this.deleteAtom(atomId);

    const args = [
      'run', '--detach',
      '--name', atomId,
      '--hostname', alias,
      '--label', `${ATOM_LABEL}=${atomId}`,
      '--label', `${ZONE_LABEL}=${zoneId}`,
      '--network', zoneId,
      '--ip', net.ipAddress,
      '--network-alias', alias,
      '--restart', 'unless-stopped',
      ...this.hardeningArgs(specs),
      ...(await this.mountArgs(volumes)),
      ...(await this.certificateArgs(image)),
      ...this.envArgs(env),
      ...this.capabilityArgs(image),
      ...this.sysctlArgs(image),
      this.imageRef(image),
      ...this.commandArgs(image),
    ];

    console.log(`Starting atom ${atomId} on ${zoneId} at ${net.ipAddress}`);
    await this.docker(args);
  }

  public async stopAtom(id: string): Promise<boolean> {
    const atomId = this.assertAtomId(id);

    if (!(await this.containerExists(atomId))) {
      console.log(`Atom container ${atomId} does not exist, nothing to stop`);
      return false;
    }

    await this.haltAtom(atomId);
    await this.docker(['rm', '--force', '--volumes', atomId]);

    return true;
  }

  public async haltAtom(id: string): Promise<void> {
    const atomId = this.assertAtomId(id);

    await this.docker(['stop', '--time', String(ATOM_STOP_TIMEOUT_SECONDS), atomId]);
  }

  /**
   * Identical to stopping: the container is rebuilt from the row on every start,
   * so there is no stopped container worth keeping around.
   */
  public deleteAtom(id: string): Promise<boolean> {
    return this.stopAtom(id);
  }

  public async isAtomRunning(id: string): Promise<boolean> {
    const atomId = this.assertAtomId(id);

    const output = await this.docker([
      'ps', '--quiet', '--filter', `name=^${atomId}$`,
    ]);

    return output.trim().length > 0;
  }

  public async getRunningAtoms(): Promise<string[]> {
    const output = await this.docker([
      'ps', '--filter', `label=${ATOM_LABEL}`, '--format', '{{.Names}}',
    ]);

    return output.split('\n').map((line) => line.trim()).filter(Boolean);
  }

  public async reconcileAtoms(expectedIds: string[]): Promise<string[]> {
    const output = await this.docker([
      'ps', '--all', '--filter', `label=${ATOM_LABEL}`, '--format', '{{.Names}}',
    ]);

    const running = output.split('\n').map((line) => line.trim()).filter(Boolean);
    const expected = new Set(expectedIds);
    const orphans = running.filter((name) => !expected.has(name));

    for (const orphan of orphans) {
      console.log(`Removing orphan atom container ${orphan}`);
      await this.haltAtom(orphan);
      await this.docker(['rm', '--force', orphan]);
    }

    return orphans;
  }

  public async reconcileZoneNetworks(expectedZoneIds: string[]): Promise<string[]> {
    const output = await this.docker([
      'network', 'ls', '--filter', `label=${ZONE_LABEL}`, '--format', '{{.Name}}',
    ]);

    const networks = output.split('\n').map((line) => line.trim()).filter(Boolean);
    const expected = new Set(expectedZoneIds);
    const orphans = networks.filter((name) => !expected.has(name));

    for (const orphan of orphans) {
      console.log(`Removing orphan docker network ${orphan}`);
      await this.docker(['network', 'rm', orphan]);
    }

    return orphans;
  }

  /**
   * Atoms are torn down before their networks: Docker refuses to remove a
   * network that still has an endpoint attached.
   */
  public async forceResetNucleus(): Promise<{
    removedAtoms: string[];
    removedNetworks: string[];
  }> {
    const removedAtoms = await this.reconcileAtoms([]);
    const removedNetworks = await this.reconcileZoneNetworks([]);

    return { removedAtoms, removedNetworks };
  }

  public async assertFirewallIsolation(): Promise<void> {
    const chains = await Command.runCommand('sudo', ['nft', 'list', 'chains']);

    const dockerChains = [...chains.matchAll(/^\s*chain\s+(DOCKER[\w-]*)\b/gm)].map(
      ([, chain]) => chain,
    );

    if (dockerChains.length) {
      throw new Error(
        `The Docker daemon is managing packet filtering (found nftables chains: ${[
          ...new Set(dockerChains),
        ].join(', ')}). Set "iptables": false in /etc/docker/daemon.json and restart it ` +
        'before running atoms, or it will clobber the mesh and fail2ban rules.',
      );
    }
  }

  private async networkExists(zoneId: string): Promise<boolean> {
    const output = await this.docker([
      'network', 'ls', '--quiet', '--filter', `name=^${zoneId}$`,
    ]);

    return output.trim().length > 0;
  }

  private async containerExists(atomId: string): Promise<boolean> {
    const output = await this.docker([
      'ps', '--all', '--quiet', '--filter', `name=^${atomId}$`,
    ]);

    return output.trim().length > 0;
  }

  private imageRef(image: AtomImageSource): string {
    const registry = this.assertMatches(
      image.registry, SAFE_REGISTRY, 'image registry',
    );
    const repository = this.assertMatches(
      image.repository, SAFE_REPOSITORY, 'image repository',
    );

    if (image.digest) {
      const digest = this.assertMatches(image.digest, SAFE_DIGEST, 'image digest');
      return `${registry}/${repository}@${digest}`;
    }

    const tag = this.assertMatches(image.tag, SAFE_TAG, 'image tag');
    return `${registry}/${repository}:${tag}`;
  }

  // --- Volumes ---

  public async createAtomVolume(
    volumeId: number,
    sizeGiB: number,
  ): Promise<string> {
    const id = this.assertVolumeId(volumeId);

    if (!Number.isInteger(sizeGiB) || sizeGiB <= 0) {
      throw new TypeError(`Invalid volume size: ${sizeGiB}`);
    }

    const name = this.volumeName(id);

    if (await this.logicalVolumeExists(id)) {
      throw new Error(
        `Volume ${name} already exists on ${this.volumeGroup()}: remove it before recreating it`,
      );
    }

    console.log(`Creating ${sizeGiB}GiB volume ${name}`);

    await Command.runCommand('sudo', [
      'lvcreate', '--yes', '--size', `${sizeGiB}G`, '--name', name, this.volumeGroup(),
    ]);

    await this.formatWithDataDirectory(id);
    await this.registerDockerVolume(id);

    return this.volumeDevice(id);
  }

  public async resizeAtomVolume(
    hostPath: string,
    sizeGiB: number,
  ): Promise<void> {
    const id = this.assertVolumeHostPath(hostPath);

    if (!Number.isInteger(sizeGiB) || sizeGiB <= 0) {
      throw new TypeError(`Invalid volume size: ${sizeGiB}`);
    }

    if (!(await this.logicalVolumeExists(id))) {
      throw new Error(
        `Volume ${this.volumeName(id)} does not exist on ${this.volumeGroup()}`,
      );
    }

    const device = this.volumeDevice(id);

    console.log(`Growing volume ${this.volumeName(id)} to ${sizeGiB}GiB`);

    await Command.runCommand('sudo', [
      'lvextend', '--size', `${sizeGiB}G`, device,
    ]);

    await Command.runCommand('sudo', ['e2fsck', '-f', '-p', device]);
    await Command.runCommand('sudo', ['resize2fs', device]);
  }

  public async deleteAtomVolume(hostPath: string): Promise<boolean> {
    const id = this.assertVolumeHostPath(hostPath);

    await this.docker(['volume', 'rm', '--force', this.volumeName(id)]);

    if (!(await this.logicalVolumeExists(id))) {
      console.log(`Volume ${this.volumeName(id)} is already gone`);
      return false;
    }

    await Command.runCommand('sudo', [
      'lvremove', '--yes', this.volumeDevice(id),
    ]);

    return true;
  }

  public async ensureAtomVolumeRegistered(hostPath: string): Promise<void> {
    const id = this.assertVolumeHostPath(hostPath);

    if (!(await this.logicalVolumeExists(id))) {
      throw new Error(
        `Volume ${this.volumeName(id)} does not exist on ${this.volumeGroup()}`,
      );
    }

    await this.registerDockerVolume(id);
  }

  private async formatWithDataDirectory(id: number): Promise<void> {
    const seed = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), `atomvol-${id}-`),
    );

    try {
      await fsPromises.mkdir(path.join(seed, ATOM_VOLUME_DATA_DIR));

      await Command.runCommand('sudo', [
        'mkfs.ext4', '-q', '-L', this.volumeName(id),
        '-d', seed, this.volumeDevice(id),
      ]);
    } finally {
      await fsPromises.rm(seed, { recursive: true, force: true });
    }
  }

  private async registerDockerVolume(id: number): Promise<void> {
    if (await this.dockerVolumeExists(id)) {
      return;
    }

    await this.docker([
      'volume', 'create',
      '--driver', 'local',
      '--opt', 'type=ext4',
      '--opt', `device=${this.volumeDevice(id)}`,
      this.volumeName(id),
    ]);
  }

  private async dockerVolumeExists(id: number): Promise<boolean> {
    const output = await this.docker([
      'volume', 'ls', '--quiet', '--filter', `name=^${this.volumeName(id)}$`,
    ]);

    return output.trim().length > 0;
  }

  private async logicalVolumeExists(id: number): Promise<boolean> {
    try {
      await Command.runCommand('sudo', [
        'lvs', '--noheadings', this.volumeDevice(id),
      ]);
      return true;
    } catch {
      return false;
    }
  }

  private async mountArgs(volumes: AtomVolumeMount[]): Promise<string[]> {
    const args: string[] = [];

    for (const volume of volumes) {
      if (!volume.hostPath) {
        throw new Error(`Volume ${volume.id} has no host path yet`);
      }

      const id = this.assertVolumeHostPath(volume.hostPath);
      const destination = this.assertMatches(
        volume.mountPoint, SAFE_MOUNT_POINT, 'volume mount point',
      );

      await this.ensureAtomVolumeRegistered(volume.hostPath);

      args.push(
        '--mount',
        `type=volume,source=${this.volumeName(id)},destination=${destination}` +
        `,volume-subpath=${ATOM_VOLUME_DATA_DIR}`,
      );
    }

    return args;
  }

  // --- Certificates ---

  private async certificateArgs(image: AtomImageSource): Promise<string[]> {
    if (!image.certMountPoint) {
      return [];
    }

    const destination = this.assertMatches(
      image.certMountPoint, SAFE_MOUNT_POINT, 'certificate mount point',
    );
    const source = path.posix.join(this.certificateRoot(), this.certificateDomain());

    try {
      await fsPromises.access(source);
    } catch {
      throw new Error(
        `No certificate directory at ${source}, but the image asks for TLS material on ` +
        `${destination}. Run marppa-cert-sync.service and check its manifest.`,
      );
    }

    return [
      '--mount',
      `type=bind,source=${source},destination=${destination},readonly`,
    ];
  }

  private certificateRoot(): string {
    const configured = process.env.ATOM_CERT_ROOT?.trim() || DEFAULT_CERT_ROOT;

    return this.assertMatches(configured, SAFE_MOUNT_POINT, 'atom certificate root');
  }

  private certificateDomain(): string {
    const configured = process.env.ATOM_CERT_DOMAIN?.trim();

    if (!configured) {
      throw new Error(
        'ATOM_CERT_DOMAIN is unset, so there is no certificate to hand an image that ' +
        'declares a certificate mount point',
      );
    }

    return this.assertMatches(configured, SAFE_CERT_DOMAIN, 'atom certificate domain');
  }

  private volumeGroup(): string {
    return atomVolumeGroup();
  }

  private volumeName(id: number): string {
    return atomVolumeName(id);
  }

  private volumeDevice(id: number): string {
    return `/dev/${this.volumeGroup()}/${this.volumeName(id)}`;
  }

  private assertVolumeId(volumeId: number): number {
    if (!Number.isInteger(volumeId) || volumeId <= 0) {
      throw new TypeError(`Invalid volume id: ${volumeId}`);
    }

    return volumeId;
  }

  private assertVolumeHostPath(hostPath: string): number {
    const id = Number(path.posix.basename(hostPath).replace('atomvol-', ''));

    if (path.posix.normalize(hostPath) !== this.volumeDevice(id)) {
      throw new Error(`Invalid volume host path: ${hostPath}`);
    }

    return this.assertVolumeId(id);
  }

  private envArgs(env: AtomEnvironment): string[] {
    return Object.entries(env).flatMap(([key, value]) => [
      '--env',
      `${this.assertMatches(key, SAFE_ENV_KEY, 'env var name')}=${this.assertMatches(
        value, SAFE_ENV_VALUE, 'env var value',
      )}`,
    ]);
  }

  /**
   * Atoms of different companies live in different zones, but the host is
   * shared: an unbounded container starves the workers and every other zone's
   * atoms long before anyone notices.
   */
  private hardeningArgs(specs: AtomResourceSpecs): string[] {
    return [
      '--security-opt', 'no-new-privileges',
      '--cap-drop', 'ALL',
      '--pids-limit', this.limit('ATOM_PIDS_LIMIT', '512'),
      '--memory', `${specs.ramMB}m`,
      '--cpus', String(specs.cpuCores),
      '--tmpfs', `/tmp:rw,nosuid,nodev,mode=1777,size=${this.limit('ATOM_TMP_SIZE', '64m')}`,
    ];
  }

  private limit(variable: string, fallback: string): string {
    const configured = process.env[variable]?.trim();
    if (!configured) {
      return fallback;
    }

    return this.assertMatches(configured, SAFE_LIMIT, variable);
  }

  private capabilityArgs(image: AtomImageSource): string[] {
    const baseline = BASELINE_CAPABILITIES.flatMap((capability) => [
      '--cap-add',
      capability,
    ]);

    const capabilities = (image.capabilities ?? []).map((capability) =>
      this.assertMatches(capability, SAFE_CAPABILITY, 'capability'),
    );

    const forbidden = forbiddenCapabilities(capabilities);
    if (forbidden.length) {
      throw new Error(
        `Refusing to grant ${forbidden.join(', ')}: equivalent to root on the host, ` +
        'which would let this container disable the nftables rules isolating every zone.',
      );
    }

    const requested = capabilities.flatMap((capability) => ['--cap-add', capability]);

    return [...baseline, ...requested];
  }

  private sysctlArgs(image: AtomImageSource): string[] {
    const sysctls = (image.sysctls ?? {}) as Record<string, unknown>;

    return Object.entries(sysctls).flatMap(([key, value]) => [
      '--sysctl',
      `${this.assertMatches(key, SAFE_SYSCTL_KEY, 'sysctl name')}=${this.assertMatches(
        String(value), SAFE_SYSCTL_VALUE, 'sysctl value',
      )}`,
    ]);
  }

  private commandArgs(image: AtomImageSource): string[] {
    return (image.command ?? []).map((token) =>
      this.assertMatches(token, SAFE_COMMAND_TOKEN, 'command token'),
    );
  }

  private assertAtomId(id: string): string {
    return this.assertMatches(id, SAFE_ATOM_ID, 'atom id');
  }

  private assertZoneId(id: string): string {
    return this.assertMatches(id, SAFE_ZONE_ID, 'zone id');
  }

  private assertDnsLabel(name: string): string {
    return this.assertMatches(name, SAFE_DNS_LABEL, 'atom name');
  }

  private assertMatches(value: string, pattern: RegExp, label: string): string {
    if (!pattern.test(value)) {
      throw new Error(`Invalid ${label}: ${value}`);
    }

    return value;
  }

  private docker(args: string[]): Promise<string> {
    return Command.runCommand('sudo', ['docker', ...args]);
  }
}
