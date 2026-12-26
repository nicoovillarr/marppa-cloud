import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventResourceRole, EventType, ResourceStatus, StorageMedia } from '@marppa-cloud/db';
import { AbortError } from '@/event/domain/errors/AbortError';
import { EventWorker } from '@/event/application/EventWorker';
import { LinuxOrbitService } from '@/orbit/infrastructure/services/LinuxOrbitService';
import { LinuxHiveService } from '@/worker/infrastructure/LinuxHiveService';
import { WorkerStartProcessor } from '@/worker/application/WorkerStartProcessor';
import { WorkerLauncher } from '@/worker/application/WorkerLauncher';
import { HostRestoreService } from '@/system/application/HostRestoreService';
import { HostShutdownService } from '@/system/application/HostShutdownService';
import { DriftReconciler } from '@/system/application/DriftReconciler';
import { DeleteProcessor } from '@/system/application/DeleteProcessor';
import { LinuxMeshService } from '@/mesh/infrastructure/services/LinuxMeshService';
import { Command } from '@/libs/Command';
import { isValidSshPublicKey, eventJobId, signEventJob } from '@marppa-cloud/shared';
import { AppContainer } from '@/libs/Container';
import { IPChecker } from '@/system/application/IPChecker';
import { WebSocketServer } from '@/shared/infrastructure/http/WebSocketServer';
import { NftablesRuleset } from '@/libs/NftablesRuleset';
import { StorageProbe } from '@/libs/StorageProbe';
import { HostMetrics } from '@/libs/HostMetrics';
import { DockerNucleusService } from '@/nucleus/infrastructure/DockerNucleusService';

process.env.EVENT_QUEUE_HMAC_SECRET ??= 'test-event-queue-hmac-secret';
const testEventSignature = (eventId: number) =>
  signEventJob(eventId, process.env.EVENT_QUEUE_HMAC_SECRET!);

test('EventWorker marks aborted events as failed', async () => {
  let markFailedCalls = 0;
  let incrementRetryCalls = 0;

  const repository = {
    findById: async () =>
      ({
        id: 42,
        type: EventType.WORKER_START,
        createdBy: 'u-1',
        companyId: 'c-1',
        processedAt: null,
        failedAt: null,
        resources: [
          {
            resourceType: 'Worker',
            resourceId: 'w-1',
            role: EventResourceRole.PRIMARY,
          },
        ],
        properties: [],
      }) as any,
    markProcessed: async () => undefined,
    markFailed: async () => {
      markFailedCalls += 1;
    },
    incrementRetry: async () => {
      incrementRetryCalls += 1;
    },
    createEvent: async () => 1,
    addEventResource: async () => undefined,
  };

  const registry = {
    resolve: () => ({
      handle: async () => {
        throw new AbortError('stop processing');
      },
    }),
  };

  const logger = {
    info: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };

  const parentState = {
    classify: async () => ({ kind: 'ready', status: ResourceStatus.ACTIVE }),
  };

  const worker = new EventWorker(
    {} as any,
    registry as any,
    logger as any,
    parentState as any,
    repository as any,
  );

  await (worker as any).process({
    data: { eventId: 42, signature: testEventSignature(42) },
  });

  assert.equal(markFailedCalls, 1);
  assert.equal(incrementRetryCalls, 0);
});

test('EventWorker drops a job with a missing or forged signature', async () => {
  let findByIdCalls = 0;

  const repository = {
    findById: async () => {
      findByIdCalls += 1;
      return {} as any;
    },
    markProcessed: async () => undefined,
    markFailed: async () => undefined,
    incrementRetry: async () => undefined,
    createEvent: async () => 1,
    addEventResource: async () => undefined,
  };

  const logger = {
    info: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };

  const worker = new EventWorker(
    {} as any,
    {} as any,
    logger as any,
    {} as any,
    repository as any,
  );

  await (worker as any).process({ data: { eventId: 42 } });
  await (worker as any).process({
    data: { eventId: 42, signature: 'not-the-real-signature' },
  });

  assert.equal(findByIdCalls, 0);
});

test('LinuxHiveService rejects invalid VM names before invoking virsh', async () => {
  const originalRunCommand = Command.runCommand;
  let runCommandCalls = 0;

  (Command as any).runCommand = async () => {
    runCommandCalls += 1;
    return '';
  };

  try {
    const service = new LinuxHiveService();
    await assert.rejects(() => service.startWorker('bad;name'));
    assert.equal(runCommandCalls, 0);
  } finally {
    (Command as any).runCommand = originalRunCommand;
  }
});

test('EventWorker accepts system events with no primary resource', async () => {
  let handled = 0;
  let markFailedCalls = 0;

  const repository = {
    findById: async () =>
      ({
        id: 48,
        type: EventType.SYSTEM_RESET,
        createdBy: 'u-1',
        companyId: 'c-1',
        processedAt: null,
        failedAt: null,
        resources: [],
        properties: [],
      }) as any,
    markProcessed: async () => undefined,
    markFailed: async () => {
      markFailedCalls += 1;
    },
    incrementRetry: async () => undefined,
    createEvent: async () => 1,
    addEventResource: async () => undefined,
  };

  const registry = {
    resolve: () => ({
      handle: async () => {
        handled += 1;
      },
    }),
  };

  const logger = {
    info: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };

  const worker = new EventWorker(
    {} as any,
    registry as any,
    logger as any,
    { classify: async () => ({ kind: 'ready' }) } as any,
    repository as any,
  );

  await (worker as any).process({
    data: { eventId: 48, signature: testEventSignature(48) },
  });

  assert.equal(handled, 1);
  assert.equal(markFailedCalls, 0);
});

test('WebSocketServer throttles a socket that floods EXEC_OPEN', async () => {
  const logger = {
    info: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };

  const server = new WebSocketServer(
    logger as any,
    {} as any,
    { open: async () => { throw new Error('should not reach exec service'); } } as any,
    { open: async () => { throw new Error('should not reach console service'); } } as any,
  );

  const sent: any[] = [];
  const socket = {
    userId: 'u-1',
    companyId: 'c-1',
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw)),
    execOpenRate: { count: Number.MAX_SAFE_INTEGER, windowStart: Date.now() },
  };

  await (server as any).handleExecOpen(socket, {
    sessionId: '11111111-1111-1111-1111-111111111111',
    resourceType: 'worker',
    resourceId: 'w-1',
    cols: 80,
    rows: 24,
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'EXEC_ERROR');
  assert.match(sent[0].data.message, /Too many console sessions/);
});

test('WebSocketServer drops messages once a socket exceeds the generic flood limit', async () => {
  const logger = {
    info: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };

  const server = new WebSocketServer(logger as any, {} as any, {} as any, {} as any);

  let unsubscribeCalls = 0;
  (server as any).handleUnsubscribe = () => {
    unsubscribeCalls += 1;
  };

  const socket = {
    userId: 'u-1',
    companyId: 'c-1',
    messageRate: { count: Number.MAX_SAFE_INTEGER, windowStart: Date.now() },
  };

  await (server as any).onMessage(
    socket,
    Buffer.from(
      JSON.stringify({ type: 'UNSUBSCRIBE_CHANNEL', data: { channel: 'hive:worker:w-1' } }),
    ),
  );

  assert.equal(unsubscribeCalls, 0);
});

function hierarchyServer(workers: Record<string, string>) {
  const prisma = {
    company: {
      findMany: async () => [
        { id: 'root', parentCompanyId: null },
        { id: 'child', parentCompanyId: 'root' },
        { id: 'grandchild', parentCompanyId: 'child' },
        { id: 'other', parentCompanyId: null },
      ],
    },
    worker: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        workers[where.id] ? { ownerId: workers[where.id] } : null,
    },
  };

  return new WebSocketServer({} as any, prisma as any, {} as any, {} as any);
}

test('WebSocketServer authorizes a parent company on its descendants resources', async () => {
  const server = hierarchyServer({ 'w-grand': 'grandchild', 'w-root': 'root' });
  const rootSocket = { companyId: 'root' };

  assert.equal(await (server as any).isChannelAuthorized(rootSocket, 'hive:worker:w-grand'), true);
  assert.equal(await (server as any).isChannelAuthorized(rootSocket, 'company:child:hive'), true);
});

test('WebSocketServer denies a company access to its ancestors and unrelated companies', async () => {
  const server = hierarchyServer({ 'w-root': 'root', 'w-other': 'other' });
  const childSocket = { companyId: 'child' };

  assert.equal(await (server as any).isChannelAuthorized(childSocket, 'hive:worker:w-root'), false);
  assert.equal(await (server as any).isChannelAuthorized(childSocket, 'hive:worker:w-other'), false);
  assert.equal(await (server as any).isChannelAuthorized(childSocket, 'hive:worker:w-missing'), false);
  assert.equal(await (server as any).isChannelAuthorized(childSocket, 'company:root:hive'), false);
});

test('LinuxOrbitService rejects injected proxy config values', () => {
  const service = new LinuxOrbitService({} as any);

  const transponder = {
    id: 't-1',
    path: '/app',
    port: 8080,
    priority: 1,
    status: ResourceStatus.ACTIVE,
    node: { ipAddress: '10.0.0.10' },
  };

  assert.throws(
    () =>
      (service as any).buildTransponderRoute({
        ...transponder,
        node: { ipAddress: '10.0.0.10\nrespond "pwned"' },
      }),
    /Invalid proxy target IP/,
  );

  assert.throws(
    () =>
      (service as any).buildTransponderRoute({
        ...transponder,
        path: '/app\n\t\trespond "pwned"',
      }),
    /Invalid route path/,
  );

  assert.throws(
    () => (service as any).buildTransponderRoute({ ...transponder, port: 99999 }),
    /Invalid proxy port/,
  );
});

test('WorkerStartProcessor does not mark unreachable workers as ACTIVE', async () => {
  // No boot budget: one connectivity attempt, then straight to diagnostics.
  process.env.WORKER_BOOT_TIMEOUT_MS = '0';

  const statusUpdates: string[] = [];

  const prisma = {
    worker: {
      findUnique: async () =>
        ({
          id: 'w-1',
          status: ResourceStatus.QUEUED,
          ownerId: 'owner-1',
          macAddress: '00:11:22:33:44:55',
          node: {
            ipAddress: '10.0.0.5',
            zoneId: 'z-1',
            status: ResourceStatus.ACTIVE,
          },
        }) as any,
      update: async ({ data }: { data: { status: ResourceStatus } }) => {
        statusUpdates.push(data.status);
      },
    },
  };

  const wsServer = {
    sendWorkerMessage: () => undefined,
  };

  const logger = {
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };

  const repository = {
    createEvent: async () => 1,
    addEventResource: async () => undefined,
  };

  const hiveService = {
    startWorker: async () => undefined,
    getWorkerVnet: async () => 'vnet0',
    diagnoseWorkerNetwork: async () => ({
      vmRunning: true,
      vmInterfaces: [],
      vmHasInterface: true,
      vnetExists: true,
      vnetConnectedToBridge: true,
      vmConsoleAccessible: false,
      cloudInitComplete: false,
      dhcpRequestVisible: false,
    }),
    checkCloudInitStatus: async () => ({
      cloudInitExists: true,
      cloudInitComplete: false,
      networkConfigured: false,
      sshConfigured: false,
    }),
    testWorkerLogin: async () => false,
    forceStopWorker: async () => undefined,
  };

  const meshService = {
    linkVnetToBridge: async () => undefined,
    verifyWorkerConnectivity: async () => false,
    diagnoseBridgeConnectivity: async () => ({
      bridgeExists: true,
      bridgeUp: true,
      dhcpConfigExists: true,
      ipInDhcpRange: true,
      arpEntry: false,
      pingSuccessful: false,
    }),
    forceRenewDhcpLease: async () => false,
    fixVnetBridgeConnection: async () => false,
  };

  const processor = new WorkerStartProcessor(
    prisma as any,
    wsServer as any,
    logger as any,
    repository as any,
    hiveService as any,
    meshService as any,
    new WorkerLauncher(hiveService as any, meshService as any),
  );

  const event = {
    id: 99,
    retries: 0,
    createdBy: 'u-1',
    companyId: 'c-1',
    resources: [{ resourceType: 'Worker', resourceId: 'w-1' }],
    properties: [],
  } as any;

  await assert.rejects(() => processor.handle(event), AbortError);
  assert.deepEqual(statusUpdates, [
    ResourceStatus.PROVISIONING,
    ResourceStatus.FAILED,
  ]);
});


test('Command kills a child that outlives its timeout', async () => {
  const started = Date.now();

  await assert.rejects(
    () => Command.runCommand('node', ['-e', 'setTimeout(() => {}, 60000)'], false, 300),
    /timed out after 300ms/,
  );

  assert.ok(
    Date.now() - started < 10000,
    'the timeout must settle the promise instead of waiting for the child',
  );
});

test('Command without a timeout still resolves normally', async () => {
  const output = await Command.runCommand('node', ['-e', 'process.stdout.write("ok")']);

  assert.equal(output, 'ok');
});

test('Command timeout does not fire for a command that finishes in time', async () => {
  const output = await Command.runCommand(
    'node',
    ['-e', 'process.stdout.write("fast")'],
    false,
    10000,
  );

  assert.equal(output, 'fast');
});


test('IPChecker constructor params all resolve to injectable tokens', () => {
  const tokens: unknown[] = (AppContainer as any)._resolveParamTokens(IPChecker);

  assert.ok(tokens.length > 0, 'IPChecker must declare its dependencies');

  // A primitive here means the container would look for a provider registered
  // under `Number`/`String` and blow up while building the graph.
  for (const token of tokens) {
    assert.ok(
      token !== Number && token !== String && token !== Boolean,
      `IPChecker has a primitive constructor param (${String(token)}); it cannot be injected`,
    );
  }
});


test('the shared SSH key rule accepts what the API accepts', () => {
  const body = 'AAAAB3NzaC1yc2EAAAADAQABAAABgQCv';

  assert.ok(isValidSshPublicKey(`ssh-rsa ${body}`), 'no comment');
  assert.ok(isValidSshPublicKey(`ssh-rsa ${body} nico@laptop`), 'plain comment');
  assert.ok(isValidSshPublicKey(`ssh-rsa ${body} mi notebook vieja`), 'comment with spaces');
  assert.ok(isValidSshPublicKey(`  ssh-ed25519 ${body}  `), 'surrounding whitespace');
  assert.ok(isValidSshPublicKey(`ecdsa-sha2-nistp521 ${body} x`), 'any ecdsa curve');

  assert.ok(!isValidSshPublicKey(`ssh-rsa ${body}
ssh-rsa ${body}`), 'embedded newline');
  assert.ok(!isValidSshPublicKey(`not-a-type ${body}`), 'unknown key type');
  assert.ok(!isValidSshPublicKey('ssh-rsa'), 'no body');
});

test('event job ids are never bare integers', () => {
  assert.equal(eventJobId(91), 'event-91');
  assert.ok(!/^\d+$/.test(eventJobId(91)), 'BullMQ rejects a fully numeric custom id');
});

test('NftablesRuleset detects a default-deny output policy', () => {
  const hardened = `
table inet filter {
  chain input {
    type filter hook input priority 0; policy drop;
  }
  chain output {
    type filter hook output priority 0; policy drop;
    udp dport 53 accept
  }
}
`;

  const openEgress = `
table inet filter {
  chain output {
    type filter hook output priority 0;
    udp dport 53 accept
  }
}
`;

  assert.equal(NftablesRuleset.hasDefaultDenyOutputPolicy(hardened), true);
  assert.equal(NftablesRuleset.hasDefaultDenyOutputPolicy(openEgress), false);
  assert.equal(NftablesRuleset.hasDefaultDenyOutputPolicy(''), false);
});


test('a Caddy config Caddy rejects is rolled back instead of left behind', async () => {
  const service = new LinuxOrbitService({} as any);
  const writes: Array<{ path: string; content: string | null }> = [];

  (service as any).readCaddySite = async () => null;
  (service as any).writeRootFile = async (path: string, content: string) => {
    writes.push({ path, content });
  };
  (service as any).removeRootFile = async (path: string) => {
    writes.push({ path, content: null });
  };
  (service as any).reloadCaddy = async () => {
    throw new Error('ambiguous site definition: ws.cloud.marppa.com');
  };

  await assert.rejects(
    () =>
      service.generatePortalConfig({
        id: 'p-evil',
        address: 'ws.cloud.marppa.com',
        transponders: [],
      }),
    /ambiguous site definition/,
  );

  assert.equal(writes.length, 2, 'the file is written and then withdrawn');
  assert.equal(writes[1].content, null, 'a portal with no previous config leaves none');
});

test('every generated portal imports the access log snippet the Caddyfile defines', () => {
  const service = new LinuxOrbitService({} as any);
  const caddyfile = readFileSync(join(__dirname, '../deploy/Caddyfile'), 'utf8');

  const site: string = (service as any).buildCaddySite(
    { id: 'p-1', address: 'app.marppa.com' },
    [],
  );

  assert.match(site, /^app\.marppa\.com \{\n\timport access_log\n/);
  assert.ok(
    caddyfile.indexOf('(access_log) {') < caddyfile.indexOf('import sites/*.caddy'),
    'the snippet must be defined before the portals that import it',
  );
  assert.ok(caddyfile.includes('(access_log) {'));
});

test('a rejected update restores the previous Caddy config', async () => {
  const service = new LinuxOrbitService({} as any);
  const previous = ['old.marppa.com {', '}', ''].join('\n');
  const writes: Array<string | null> = [];

  (service as any).readCaddySite = async () => previous;
  (service as any).writeRootFile = async (_path: string, content: string) => {
    writes.push(content);
  };
  (service as any).removeRootFile = async () => {
    writes.push(null);
  };
  (service as any).reloadCaddy = async () => {
    throw new Error('rejected');
  };

  await assert.rejects(() =>
    service.generatePortalConfig({
      id: 'p-1',
      address: 'new.marppa.com',
      transponders: [],
    }),
  );

  assert.equal(writes[writes.length - 1], previous, 'the last write restores the old site');
});

const UBUNTU_FSTAB = [
  'LABEL=cloudimg-rootfs\t/\text4\tdiscard,commit=30,errors=remount-ro\t0 1',
  'LABEL=BOOT\t/boot\text4\tdefaults\t0 2',
  'LABEL=UEFI\t/boot/efi\tvfat\tumask=0077\t0 1',
  '',
].join('\n');

test('fstab volume entry is keyed by LABEL and never a device node', () => {
  const line = LinuxHiveService.fstabLine('vol-1', '/mnt/data');

  const [source, mountPoint, type, options] = line.split(/\s+/);

  assert.equal(source, 'LABEL=vol-1');
  assert.equal(mountPoint, '/mnt/data');
  assert.equal(type, 'ext4');
  assert.ok(!/\/dev\//.test(line), 'must not reference a device node');
  assert.ok(options.split(',').includes('nofail'), 'nofail keeps a missing volume from blocking boot');
  assert.ok(
    options.split(',').includes('x-systemd.device-timeout=30s'),
    'systemd must wait for the labelled device instead of silently skipping the mount',
  );
});

test('fstab rewrite leaves the base image entries untouched', () => {
  const kept = LinuxHiveService.fstabWithoutVolume(
    UBUNTU_FSTAB,
    '/mnt/data',
    'vol-1',
  );

  assert.equal(kept, UBUNTU_FSTAB);
});

test('fstab rewrite is idempotent for a repeated attach', () => {
  const attach = (fstab: string) =>
    `${LinuxHiveService.fstabWithoutVolume(fstab, '/mnt/data', 'vol-1')}${LinuxHiveService.fstabLine('vol-1', '/mnt/data')}\n`;

  const once = attach(UBUNTU_FSTAB);
  const twice = attach(once);

  assert.equal(twice, once, 'a re-run must replace the entry, never append a second one');
  assert.equal(once.split('\n').filter((l) => l.includes('/mnt/data')).length, 1);
});

test('fstab rewrite drops a hand-written entry for the same mount point', () => {
  const handEdited = `${UBUNTU_FSTAB}UUID=1234-abcd\t/mnt/data\text4\tdefaults\t0 2\n`;

  const kept = LinuxHiveService.fstabWithoutVolume(
    handEdited,
    '/mnt/data',
    'vol-1',
  );

  assert.ok(!kept.includes('UUID=1234-abcd'), 'the duplicate mount point must go');
  assert.equal(kept, UBUNTU_FSTAB);
});

test('fstab rewrite drops a stale entry for the same volume at another mount point', () => {
  const moved = `${UBUNTU_FSTAB}LABEL=vol-1\t/mnt/old\text4\tdefaults,nofail\t0 2\n`;

  const kept = LinuxHiveService.fstabWithoutVolume(
    moved,
    '/mnt/data',
    'vol-1',
  );

  assert.ok(!kept.includes('/mnt/old'), 'the volume must not stay mounted at its previous path');
  assert.equal(kept, UBUNTU_FSTAB);
});

test('fstab rewrite keeps another volume mounted elsewhere', () => {
  const withSibling = `${UBUNTU_FSTAB}LABEL=vol-2\t/mnt/other\text4\tdefaults,nofail\t0 2\n`;

  const kept = LinuxHiveService.fstabWithoutVolume(
    withSibling,
    '/mnt/data',
    'vol-1',
  );

  assert.ok(kept.includes('LABEL=vol-2'), 'an unrelated volume must survive the rewrite');
});

test('a legacy .prepared marker forces exactly one re-prep', () => {
  const legacy = new Date().toISOString();

  assert.equal(
    LinuxHiveService.markedFingerprint(legacy),
    null,
    'a bare timestamp carries no recipe, so it cannot count as prepared',
  );

  const fresh = JSON.stringify({
    fingerprint: LinuxHiveService.baseImageFingerprint(),
    preparedAt: legacy,
  });

  assert.equal(
    LinuxHiveService.markedFingerprint(fresh),
    LinuxHiveService.baseImageFingerprint(),
    'the marker written after that re-prep must match and stop re-preparing',
  );
});

test('a marker for a different recipe does not count as prepared', () => {
  const stale = JSON.stringify({ fingerprint: 'a'.repeat(64) });

  assert.notEqual(
    LinuxHiveService.markedFingerprint(stale),
    LinuxHiveService.baseImageFingerprint(),
  );
});

test('an unreadable or corrupt marker re-preps instead of skipping', () => {
  assert.equal(LinuxHiveService.markedFingerprint(null), null);
  assert.equal(LinuxHiveService.markedFingerprint('{not json'), null);
  assert.equal(LinuxHiveService.markedFingerprint('{}'), null);
  assert.equal(LinuxHiveService.markedFingerprint('{"fingerprint":42}'), null);
});

test('the base image fingerprint is stable across runs', () => {
  assert.equal(
    LinuxHiveService.baseImageFingerprint(),
    LinuxHiveService.baseImageFingerprint(),
  );
  assert.match(LinuxHiveService.baseImageFingerprint(), /^[0-9a-f]{64}$/);
});

test('atoms get a fresh tmpfs /tmp so a docker restart never trips fs.protected_regular', () => {
  const args: string[] = (new DockerNucleusService() as any).hardeningArgs({ ramMB: 256, cpuCores: 1 });
  const tmpfs = args[args.indexOf('--tmpfs') + 1];

  assert.ok(args.includes('--tmpfs'));
  assert.match(tmpfs, /^\/tmp:/);
  assert.ok(tmpfs.split(',').includes('mode=1777'));
  assert.ok(tmpfs.split(',').includes('nosuid'));
  assert.match(tmpfs, /,size=[0-9]+[a-z]?(,|$)/);
});

test('StorageProbe reads the media of the disk under a logical volume', () => {
  const sata = [
    'TYPE="lvm" ROTA="0" TRAN=""',
    'TYPE="part" ROTA="0" TRAN=""',
    'TYPE="disk" ROTA="0" TRAN="sata"',
  ].join('\n');
  const nvme = 'TYPE="lvm" ROTA="0" TRAN=""\nTYPE="disk" ROTA="0" TRAN="nvme"';
  const spinning = 'TYPE="disk" ROTA="1" TRAN="sata"\nTYPE="disk" ROTA="0" TRAN="nvme"';

  assert.equal(StorageProbe.mediaOf(sata), StorageMedia.SSD);
  assert.equal(StorageProbe.mediaOf(nvme), StorageMedia.NVME);
  assert.equal(StorageProbe.mediaOf(spinning), StorageMedia.HDD);
  assert.equal(StorageProbe.mediaOf('TYPE="lvm" ROTA="0" TRAN=""'), null);
});

test('StorageProbe sizes the atom volume pool as free extents plus atom volumes', () => {
  const gib = 1024 ** 3;
  const free = Math.round(247.96 * gib);
  const lvs = [
    `  atomvol-1|${4 * gib}|${free}|/dev/sda1(114432)`,
    `  atomvol-2|${4 * gib}|${free}|/dev/sda1(115456)`,
    `  atomvol-3|${5 * gib}|${free}|/dev/sda1(116480)`,
    `  data|${Math.round(223.52 * gib)}|${free}|/dev/sda1(57222)`,
    `  libvirt-images|${Math.round(447.04 * gib)}|${free}|/dev/sda1(0)`,
  ].join('\n');

  const pool = StorageProbe.volumeGroupPool(lvs, 'atomvol-');

  assert.equal(pool.sizeGB, 260);
  assert.equal(pool.allocatedGB, 13);
  assert.deepEqual(pool.physicalVolumes, ['/dev/sda1']);
  assert.throws(() => StorageProbe.volumeGroupPool('', 'atomvol-'));
});

test('HostMetrics derives host CPU usage from two /proc/stat readings', () => {
  const before = HostMetrics.cpuTimes('cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 1 1 1');
  const after = HostMetrics.cpuTimes('cpu  200 0 200 1300 300 0 0 0 0 0\ncpu0 1 1 1 1');

  assert.deepEqual(before, { totalTicks: 1000, idleTicks: 800 });
  assert.equal(HostMetrics.cpuPercent(before, after), 20);
  assert.equal(HostMetrics.cpuPercent(after, after), 0);
});

test('HostMetrics counts reclaimable memory as free', () => {
  const memory = HostMetrics.memoryInfo(
    'MemTotal:       32795648 kB\nMemFree:         1048576 kB\nMemAvailable:   16777216 kB\n',
  );

  assert.deepEqual(memory, { totalMB: 32027, usedMB: 15643 });
  assert.throws(() => HostMetrics.memoryInfo('MemFree: 1 kB'));
});

test('HostMetrics measures platform cgroups without their inactive page cache', () => {
  const workingSet = HostMetrics.cgroupWorkingSetBytes(
    '3221225472\n',
    'anon 2147483648\ninactive_file 1073741824\nactive_file 0\n',
  );
  assert.equal(workingSet, 2147483648);
  assert.equal(HostMetrics.cgroupCpuUsageUsec('usage_usec 5000000\nuser_usec 1\n'), 5000000);

  const previous = new Map([
    ['/sys/fs/cgroup/machine.slice', { cpuUsageUsec: 10_000_000, workingSetBytes: 0 }],
    ['/sys/fs/cgroup/system.slice/docker-gone.scope', { cpuUsageUsec: 1, workingSetBytes: 0 }],
  ]);
  const current = new Map([
    ['/sys/fs/cgroup/machine.slice', { cpuUsageUsec: 70_000_000, workingSetBytes: workingSet }],
    ['/sys/fs/cgroup/system.slice/docker-new.scope', { cpuUsageUsec: 999_000_000, workingSetBytes: 1048576 }],
  ]);

  assert.equal(HostMetrics.platformCpuPercent(previous, current, 60_000_000, 12), 8.3);
  assert.equal(HostMetrics.platformMemoryMB(current), 2049);
});

test('HostMetrics lists each block-device filesystem once and skips container mounts', () => {
  const findmnt = [
    'TARGET="/" SOURCE="/dev/mapper/vg_system-root" FSTYPE="ext4" SIZE="39996882944" USED="15032385536"',
    'TARGET="/proc" SOURCE="proc" FSTYPE="proc" SIZE="0" USED="0"',
    'TARGET="/var/lib/libvirt/images" SOURCE="/dev/mapper/vg_data-libvirt--images" FSTYPE="ext4" SIZE="471372386304" USED="65498251264"',
    'TARGET="/var/lib/docker/volumes/atomvol-1/_data" SOURCE="/dev/mapper/vg_data-atomvol--1" FSTYPE="ext4" SIZE="4227530752" USED="1"',
    'TARGET="/mnt/bind" SOURCE="/dev/mapper/vg_system-root[/srv]" FSTYPE="ext4" SIZE="39996882944" USED="15032385536"',
  ].join('\n');

  const filesystems = HostMetrics.filesystems(findmnt, ['/var/lib/docker/']);

  assert.deepEqual(
    filesystems.map(({ mountPoint, device }) => [mountPoint, device]),
    [
      ['/', '/dev/mapper/vg_system-root'],
      ['/var/lib/libvirt/images', '/dev/mapper/vg_data-libvirt--images'],
    ],
  );
  assert.equal(filesystems[1].usedBytes, 65498251264);
});

const silentLogger = {
  info: () => undefined,
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

async function withCommandStub<T>(
  stub: (cmd: string, args: string[]) => Promise<string>,
  action: () => Promise<T>,
): Promise<T> {
  const original = Command.runCommand;
  Command.runCommand = ((cmd: string, args: string[] = []) => stub(cmd, args)) as typeof Command.runCommand;

  try {
    return await action();
  } finally {
    Command.runCommand = original;
  }
}

function hostRestoreFixture(overrides: {
  activeAtoms?: string[];
  activeWorkers?: string[];
  runningAtoms?: string[];
  runningWorkers?: string[];
  launchWorker?: (id: string) => Promise<void>;
  isStillActive?: (id: string) => boolean;
}) {
  process.env.HOST_RESTORE_RETRY_DELAY_MS = '0';
  process.env.HOST_RESTORE_WORKER_STAGGER_MS = '0';

  const steps: string[] = [];
  const isStillActive = overrides.isStillActive ?? (() => true);
  const prisma = {
    atom: {
      findMany: async () => (overrides.activeAtoms ?? []).map((id) => ({ id })),
      findFirst: async ({ where }: any) => (isStillActive(where.id) ? { id: where.id } : null),
    },
    worker: {
      findMany: async () => (overrides.activeWorkers ?? []).map((id) => ({ id })),
      findFirst: async ({ where }: any) =>
        isStillActive(where.id) ? { node: { zoneId: 'z-1' } } : null,
    },
  };

  const service = new HostRestoreService(
    prisma as any,
    silentLogger as any,
    { getRunningWorkers: async () => overrides.runningWorkers ?? [] } as any,
    { getRunningAtoms: async () => overrides.runningAtoms ?? [] } as any,
    { ensureDhcpRunning: async () => { steps.push('dhcp'); } } as any,
    {
      launch: async (id: string) => {
        steps.push(id);
        await overrides.launchWorker?.(id);
      },
    } as any,
    {
      assertLaunchable: async () => undefined,
      launch: async (atom: { id: string }) => { steps.push(atom.id); },
    } as any,
  );

  return { service, steps };
}

test('a rebooted host restores DHCP, then atoms, then workers, skipping what already runs', async () => {
  const { service, steps } = hostRestoreFixture({
    activeAtoms: ['a-1', 'a-2'],
    activeWorkers: ['w-1', 'w-2'],
    runningAtoms: ['a-1'],
    runningWorkers: ['w-2'],
  });

  service.onModuleInit();
  await service.whenSettled();

  assert.deepEqual(steps, ['dhcp', 'a-2', 'w-1']);
});

test('a worker that cannot be restored is retried and does not block the next one', async () => {
  const { service, steps } = hostRestoreFixture({
    activeWorkers: ['w-1', 'w-2'],
    launchWorker: async (id) => {
      if (id === 'w-1') throw new Error('not enough memory');
    },
  });

  service.onModuleInit();
  await service.whenSettled();

  assert.deepEqual(steps, ['dhcp', 'w-1', 'w-1', 'w-1', 'w-2']);
});

test('a resource stopped by its owner during the restore is left alone', async () => {
  const { service, steps } = hostRestoreFixture({
    activeAtoms: ['a-1'],
    activeWorkers: ['w-1'],
    isStillActive: (id) => id !== 'w-1',
  });

  service.onModuleInit();
  await service.whenSettled();

  assert.deepEqual(steps, ['dhcp', 'a-1']);
});

test('DriftReconciler does not compare against the host until the restore settles', async () => {
  let settle: () => void = () => undefined;
  let comparisons = 0;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  const reconciler = new DriftReconciler(
    {} as any,
    {} as any,
    silentLogger as any,
    {} as any,
    {} as any,
    { whenSettled: () => settled } as any,
  );
  (reconciler as any).reconcileWorkers = async () => { comparisons += 1; };
  (reconciler as any).reconcileAtoms = async () => undefined;
  (reconciler as any).releaseStuckResources = async () => undefined;

  reconciler.onModuleInit();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(comparisons, 0);

  settle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await reconciler.onModuleDestroy();
  assert.equal(comparisons, 1);
});

test('DriftReconciler stops marking rows once it is being destroyed', async () => {
  const updates: string[] = [];
  let releaseList: (names: string[]) => void = () => undefined;
  const runningWorkers = new Promise<string[]>((resolve) => { releaseList = resolve; });
  const reconciler = new DriftReconciler(
    {
      worker: {
        findMany: async () => [{ id: 'w-1', status: ResourceStatus.ACTIVE, ownerId: 'c-1' }],
        update: async ({ where }: any) => { updates.push(where.id); },
      },
      atom: { findMany: async () => [] },
    } as any,
    { sendWorkerMessage: () => undefined } as any,
    silentLogger as any,
    { getRunningWorkers: () => runningWorkers } as any,
    { getRunningAtoms: async () => [] } as any,
    { whenSettled: async () => undefined } as any,
  );

  reconciler.onModuleInit();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const destroyed = reconciler.onModuleDestroy();
  releaseList([]);
  await destroyed;

  assert.deepEqual(updates, []);
});

test('a host shutdown stops managed workers before atoms and survives a failure', async () => {
  const stopped: string[] = [];
  const service = new HostShutdownService(
    silentLogger as any,
    {
      getRunningWorkers: async () => ['w-1', 'personal-vm', 'w-2'],
      stopWorker: async (id: string) => {
        if (id === 'w-1') throw new Error('libvirt went away');
        stopped.push(id);
      },
    } as any,
    {
      getRunningAtoms: async () => ['a-1'],
      haltAtom: async (id: string) => { stopped.push(id); },
    } as any,
  );

  await service.stopGuests();

  assert.deepEqual(stopped, ['w-2', 'a-1']);
});

test('only a stopping host counts as a host shutdown', async () => {
  const service = new HostShutdownService(silentLogger as any, {} as any, {} as any);

  const commands: string[] = [];
  const stopping = await withCommandStub(
    async (cmd, args) => {
      commands.push([cmd, ...args].join(' '));
      return 'stopping\n';
    },
    () => service.isHostStopping(),
  );

  assert.equal(stopping, true);
  assert.deepEqual(commands, ['sudo systemctl show --property=SystemState --value']);
  assert.equal(await withCommandStub(async () => 'running\n', () => service.isHostStopping()), false);
  assert.equal(
    await withCommandStub(async () => { throw new Error('no bus'); }, () => service.isHostStopping()),
    false,
  );
});

test('stopping an atom lets it exit before its container is removed', async () => {
  const commands: string[] = [];

  await withCommandStub(
    async (_cmd, args) => {
      commands.push(args.join(' '));
      return args.includes('ps') ? 'abc123' : '';
    },
    () => new DockerNucleusService().stopAtom('a-1'),
  );

  const stop = commands.findIndex((command) => command.includes('stop --time 60 a-1'));
  const remove = commands.findIndex((command) => command.includes('rm --force --volumes a-1'));
  assert.ok(stop >= 0);
  assert.ok(remove > stop);
});

test('dnsmasq starts only after every zone bridge has an address', async () => {
  const service = new LinuxMeshService();
  (service as any).listActiveZones = async () => ['z-1ef510', 'z-50f62d'];
  const commands: string[] = [];
  const partial = '1: lo    inet 127.0.0.1/8 scope host lo\n4: z-1ef510    inet 10.0.0.9/29 scope global z-1ef510';
  const complete = `${partial}\n5: z-50f62d    inet 10.0.0.33/29 scope global z-50f62d`;
  let reads = 0;

  await withCommandStub(
    async (cmd, args) => {
      commands.push([cmd, ...args].join(' '));
      if (cmd !== 'ip') return '';
      reads += 1;
      return reads === 1 ? partial : complete;
    },
    () => service.ensureDhcpRunning(),
  );

  assert.equal(reads, 2);
  assert.equal(commands.at(-1), 'sudo systemctl start dnsmasq');
});

test('a table that cannot be cleaned does not stop the ones after it', async () => {
  const statements: string[] = [];
  const processor = new DeleteProcessor(
    {
      $queryRawUnsafe: async () => [{ table_name: 'Portal' }, { table_name: 'WorkerDisk' }],
      $executeRaw: async (parts: TemplateStringsArray, ...values: any[]) => {
        const statement = parts.reduce(
          (sql, part, index) => sql + part + (values[index]?.sql ?? '?'), '',
        );
        statements.push(statement);
        if (statement.includes('DELETE FROM "Portal"')) throw new Error('foreign key');
        return 0;
      },
    } as any,
    60_000,
    silentLogger as any,
  );

  processor.onModuleInit();
  await new Promise((resolve) => setTimeout(resolve, 20));
  processor.onModuleDestroy();

  assert.match(statements[0], /DELETE FROM "Transponder"\s+USING "Portal"/);
  assert.match(statements[1], /DELETE FROM "Portal"/);
  assert.match(statements[2], /DELETE FROM "WorkerDisk"/);
});
