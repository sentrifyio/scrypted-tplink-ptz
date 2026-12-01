import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from './fixtures/c540w.json';
import {
    PtzSession,
    PtzSessionClient,
    PtzSessionControllerOptions,
    PtzSessionStorage,
    SessionConnection,
    connectionFingerprint,
    detectionCacheKey,
    homePresetKey,
} from '../src/ptz-session';
import { VigiError } from '../src/vigi-error';
import { VigiParkConfig, parsePresets, parseTours } from '../src/vigi-types';

class FakeStorage implements PtzSessionStorage {
    values = new Map<string, string>();
    getItem(key: string): string | undefined {
        return this.values.get(key);
    }
    setItem(key: string, value: string): void {
        this.values.set(key, value);
    }
    removeItem(key: string): void {
        this.values.delete(key);
    }
}

const connectionA: SessionConnection = {
    host: '192.168.1.50',
    port: 443,
    username: 'admin',
    password: 'secret',
    channel: 0,
};

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

class FakeClient implements PtzSessionClient {
    name: string;
    config: any;
    presets = parsePresets(fixture.presets).map(preset => ({ ...preset }));
    tours = parseTours(fixture.tours);
    status: any = fixture.status;
    deviceInfo: any = fixture.device_info;
    calls: { name: string; args?: any }[] = [];

    failConfig?: unknown;
    failPresets?: unknown;
    failTours?: unknown;
    failParkConfig?: unknown;
    failStatus?: unknown;
    failRelative?: unknown;
    relativeGate?: Promise<void>;
    ptzConfigGate?: Promise<void>;
    omitParkConfig = false;
    stopGate?: Promise<void>;
    stopCalls = 0;
    closed = false;
    events: string[];

    constructor(name: string, events: string[] = []) {
        this.name = name;
        this.events = events;
        this.config = {
            capability: JSON.parse(JSON.stringify(fixture.capability)),
            basic_config: JSON.parse(JSON.stringify(fixture.basic_config)),
            park_config: JSON.parse(JSON.stringify(fixture.park_config)),
        };
    }

    async getPtzConfig() {
        this.calls.push({ name: 'getPtzConfig' });
        if (this.failConfig)
            throw this.failConfig;
        if (this.ptzConfigGate)
            await this.ptzConfigGate;
        if (this.omitParkConfig) {
            const rest = { ...this.config };
            delete rest.park_config;
            return rest;
        }
        return this.config;
    }
    async getParkConfig() {
        this.calls.push({ name: 'getParkConfig' });
        if (this.failParkConfig)
            throw this.failParkConfig;
        return this.config.park_config;
    }
    async getPresets() {
        this.calls.push({ name: 'getPresets' });
        if (this.failPresets)
            throw this.failPresets;
        return this.presets.map(preset => ({ ...preset }));
    }
    async getTours() {
        this.calls.push({ name: 'getTours' });
        if (this.failTours)
            throw this.failTours;
        return {
            tour_config: {},
            tour: this.tours.map(tour => ({
                [`tour_${tour.id}`]: {
                    index: String(tour.id - 1),
                    name: encodeURIComponent(tour.name),
                    status: tour.status || 'idle',
                },
            })),
        };
    }
    async getPtzStatus() {
        this.calls.push({ name: 'getPtzStatus' });
        if (this.failStatus)
            throw this.failStatus;
        return this.status;
    }
    async getDeviceInfo() {
        this.calls.push({ name: 'getDeviceInfo' });
        return this.deviceInfo;
    }
    async absoluteMove(move: any) { this.calls.push({ name: 'absoluteMove', args: move }); }
    async relativeMove(move: any) {
        this.calls.push({ name: 'relativeMove', args: move });
        if (this.failRelative)
            throw this.failRelative;
        if (this.relativeGate)
            await this.relativeGate;
    }
    async continuousMove(move: any) { this.calls.push({ name: 'continuousMove', args: move }); }
    async stop() {
        this.calls.push({ name: 'stop' });
        this.stopCalls++;
        this.events.push(`stop:${this.name}`);
        if (this.stopGate)
            await this.stopGate;
    }
    async gotoHome(move: any) { this.calls.push({ name: 'gotoHome', args: move }); }
    async gotoPreset(id: string) { this.calls.push({ name: 'gotoPreset', args: id }); }
    async setPreset(id: number, name: string, savePtz: boolean) {
        this.calls.push({ name: 'setPreset', args: { id, name, savePtz } });
    }
    async removePreset(id: string) { this.calls.push({ name: 'removePreset', args: id }); }
    async operateTour(id: number, action: string) { this.calls.push({ name: 'operateTour', args: { id, action } }); }
    async modifyTour(id: number, name: string) { this.calls.push({ name: 'modifyTour', args: { id, name } }); }
    async setParkConfig(config: VigiParkConfig) { this.calls.push({ name: 'setParkConfig', args: config }); }
    async quickPark() { this.calls.push({ name: 'quickPark' }); }
    async calibrate() { this.calls.push({ name: 'calibrate' }); }
    close() {
        this.closed = true;
        this.events.push(`close:${this.name}`);
    }
}

const controllerOptions: PtzSessionControllerOptions = {
    profile: 'auto',
    toggles: {},
    defaultSpeed: 0.5,
    continuousTimeoutMs: 2000,
    stopGraceMs: 100,
    invertPan: false,
    invertTilt: false,
};

interface TestSessionOptions {
    storage?: FakeStorage;
    connection?: SessionConnection;
    clients?: FakeClient[];
    hint?: { host?: string; username?: string };
    redetect?: boolean;
    redetectDelayMs?: number;
    verboseOptionalFailures?: boolean;
    capabilitySummary?: string;
    controllerOptions?: Partial<PtzSessionControllerOptions>;
    getConnection?: () => Promise<SessionConnection>;
    createClient?: (connection: SessionConnection) => PtzSessionClient;
    log?: (level: 'log' | 'warn' | 'error', message: string, error?: unknown) => void;
    onStateChanged?: () => void;
}

function createTestSession(options: TestSessionOptions = {}) {
    const storage = options.storage || new FakeStorage();
    const connection = options.connection || connectionA;
    const clients = options.clients || [];
    let index = 0;
    const session = new PtzSession({
        storage,
        getConnection: options.getConnection || (async () => connection),
        getControllerOptions: () => ({ ...controllerOptions, ...options.controllerOptions }),
        createClient: options.createClient || (() => {
            const client = clients[index] || new FakeClient(`client-${index}`);
            index++;
            return client;
        }),
        console: { log() {}, warn() {}, error() {} },
        log: options.log,
        onStateChanged: options.onStateChanged,
        getConnectionHint: () => options.hint || {},
        shouldRedetect: () => options.redetect === true,
        getRedetectDelayMs: () => options.redetectDelayMs ?? 10_000,
        logOptionalReadFailures: () => options.verboseOptionalFailures === true,
        getCapabilitySummary: () => options.capabilitySummary || '',
    });
    return { session, storage, connection, clients };
}

function cacheJson(storage: FakeStorage): any {
    const raw = storage.getItem(detectionCacheKey);
    return raw ? JSON.parse(raw) : undefined;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs)
            throw new Error('Timed out waiting for condition.');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

test('connection fingerprints change with host, port, username, channel and password epoch', () => {
    const base = connectionFingerprint(connectionA, 0);
    assert.notEqual(base, connectionFingerprint({ ...connectionA, host: '192.168.1.51' }, 0));
    assert.notEqual(base, connectionFingerprint({ ...connectionA, port: 8443 }, 0));
    assert.notEqual(base, connectionFingerprint({ ...connectionA, username: 'operator' }, 0));
    assert.notEqual(base, connectionFingerprint({ ...connectionA, channel: 2 }, 0));
    assert.notEqual(base, connectionFingerprint(connectionA, 1));
    assert.notEqual(base, connectionFingerprint({ ...connectionA, password: 'new-secret' }, 0));
});

test('a different camera synchronously drops the loaded detection cache', async () => {
    const storage = new FakeStorage();
    const clientA = new FakeClient('A');
    const first = createTestSession({ storage, clients: [clientA] });
    await first.session.detect();
    assert.equal(first.session.getPresetSource().length, 5);
    storage.setItem(homePresetKey, '3');
    first.session.markParkDirty();

    const fingerprintA = cacheJson(storage).fingerprint;
    assert.ok(fingerprintA);

    const clientB = new FakeClient('B');
    clientB.failPresets = new VigiError('preset read failed', 'transport');
    const second = createTestSession({
        storage,
        connection: { ...connectionA, host: '192.168.1.60' },
        clients: [clientB],
        hint: { host: '192.168.1.60' },
    });

    // The host hint is available synchronously; do not show the old names.
    assert.equal(second.session.getCachedRawCapability(), undefined);
    assert.equal(second.session.getPresetSource().length, 0);
    assert.equal(storage.getItem(detectionCacheKey), undefined);
    assert.equal(storage.getItem(homePresetKey), undefined);
    assert.equal(second.session.isParkDirty(), false);

    const result = await second.session.detect();
    assert.equal(result, undefined);
    assert.equal(second.session.getState(), 'ready');
    assert.equal(second.session.getPresetSource().length, 0);
    const cacheB = cacheJson(storage);
    assert.ok(cacheB?.fingerprint);
    assert.notEqual(cacheB.fingerprint, fingerprintA);
    assert.deepEqual(cacheB.connection, { host: '192.168.1.60', port: 443, username: 'admin' });
});

test('the same camera offline keeps the last known capability and preset names', async () => {
    const storage = new FakeStorage();
    const clientA = new FakeClient('A');
    const first = createTestSession({ storage, clients: [clientA] });
    await first.session.detect();
    const cacheA = cacheJson(storage);

    const offline = new FakeClient('offline');
    offline.failConfig = new VigiError('Camera went offline.', 'transport');
    const second = createTestSession({ storage, clients: [offline] });
    await second.session.detect(true);

    assert.equal(second.session.getState(), 'error');
    assert.equal(second.session.getRawCapability()?.pan, true);
    assert.equal(second.session.getPresetSource().length, 5);
    assert.deepEqual(cacheJson(storage), cacheA);
});

test('a failed preset read cannot publish cached preset controls disabled by the profile', async () => {
    const storage = new FakeStorage();
    const first = createTestSession({ storage });
    await first.session.detect();
    await first.session.dispose();

    for (const options of [
        { profile: 'pan-tilt' as const },
        { profile: 'custom' as const, toggles: { presets: false } },
    ]) {
        const client = new FakeClient('preset-read-failure');
        client.failPresets = new VigiError('preset read failed', 'camera');
        const { session } = createTestSession({ storage, clients: [client], controllerOptions: options });
        try {
            await session.detect(true);
            assert.equal(session.getState(), 'ready');
            assert.equal(session.getControllerCapability()?.presets, false);
            assert.deepEqual(session.getPresetSource(), []);
            assert.deepEqual(session.getScryptedCapabilities().presets, {});
        }
        finally {
            await session.dispose();
        }
    }
});

test('a password change invalidates the connection-scoped cache even A to B to A', async () => {
    const storage = new FakeStorage();
    const clientA = new FakeClient('A');
    const first = createTestSession({ storage, clients: [clientA] });
    await first.session.detect();
    storage.setItem(homePresetKey, '3');
    first.session.markParkDirty();
    assert.ok(storage.getItem(detectionCacheKey));

    first.session.bumpPasswordEpoch();

    assert.equal(storage.getItem(detectionCacheKey), undefined);
    assert.equal(storage.getItem(homePresetKey), undefined);
    assert.equal(first.session.getPresetSource().length, 0);
    assert.equal(first.session.isParkDirty(), false);
    assert.equal(Number(storage.getItem('passwordEpoch')), 1);

    // A later detection for the same host writes a new fingerprint that
    // includes the new epoch.
    const offline = new FakeClient('offline');
    offline.failConfig = new VigiError('offline', 'transport');
    const second = createTestSession({ storage, clients: [offline] });
    await second.session.detect(true);
    assert.equal(second.session.getState(), 'error');
    assert.equal(second.session.getPresetSource().length, 0);
});

test('first detection keeps a home preset configured before detection ran', async () => {
    const storage = new FakeStorage();
    storage.setItem(homePresetKey, '3');
    const { session } = createTestSession({ storage, clients: [new FakeClient('A')] });
    await session.detect();
    assert.equal(storage.getItem(homePresetKey), '3');
});

test('park config load state gates saving and a separate read enables it', async () => {
    const unsupported = new FakeClient('no-park-config');
    unsupported.omitParkConfig = true;
    unsupported.failParkConfig = new VigiError('park read failed', 'transport');
    const missing = createTestSession({ clients: [unsupported] });
    await missing.session.detect();
    assert.equal(missing.session.getState(), 'ready');
    assert.equal(missing.session.isParkConfigLoaded(), false);
    assert.equal(missing.session.getParkConfig(), undefined);
    assert.equal(missing.session.canSavePark(), false);
    assert.throws(() => missing.session.assertParkReadyForSave(), /park configuration has not been read/);

    // Explicit user edits make the save intentional, even without a read.
    missing.session.markParkDirty();
    assert.equal(missing.session.canSavePark(), true);
    missing.session.assertParkReadyForSave();

    const success = new FakeClient('park-config');
    success.omitParkConfig = true;
    const loaded = createTestSession({ clients: [success] });
    await loaded.session.detect();
    assert.equal(loaded.session.isParkConfigLoaded(), true);
    assert.equal(loaded.session.canSavePark(), true);
    assert.equal(loaded.session.getParkConfig()?.parkTime, 600);
});

test('a cached park config counts as loaded only for the same connection', async () => {
    const storage = new FakeStorage();
    const first = createTestSession({ storage, clients: [new FakeClient('A')] });
    await first.session.detect();
    assert.equal(cacheJson(storage).parkConfigLoaded, true);

    const offline = new FakeClient('offline');
    offline.failConfig = new VigiError('offline', 'transport');
    const same = createTestSession({ storage, clients: [offline] });
    // The cached park config is not trusted until ensureClient() verifies the
    // current connection.
    assert.equal(same.session.isParkConfigLoaded(), false);
    assert.equal(same.session.canSavePark(), false);
    await same.session.detect(true);
    assert.equal(same.session.getState(), 'error');
    assert.equal(same.session.isParkConfigLoaded(), true);
    // The cached config is still shown for this same connection, but a save
    // needs a current controller park read (the offline controller has none).
    assert.equal(same.session.canSavePark(), false);

    const different = createTestSession({
        storage,
        connection: { ...connectionA, host: '192.168.1.61' },
        clients: [new FakeClient('different')],
        hint: { host: '192.168.1.61' },
    });
    assert.equal(different.session.isParkConfigLoaded(), false);
});

test('a close-time stop gates a new connection and cannot stop its movement', async () => {
    const gate = deferred();
    const events: string[] = [];
    const clientA = new FakeClient('A', events);
    clientA.stopGate = gate.promise;

    const created: FakeClient[] = [];
    const storage = new FakeStorage();
    const session = new PtzSession({
        storage,
        getConnection: async () => connectionA,
        getControllerOptions: () => controllerOptions,
        createClient: () => {
            const client = created.length === 0 ? clientA : new FakeClient('B', events);
            created.push(client);
            events.push(`create:${client.name}`);
            return client;
        },
        console: { log() {}, warn() {}, error() {} },
        shouldRedetect: () => false,
    });

    await session.detect();
    await session.command({ movement: 'Continuous', pan: 0.5, tilt: 0, timeout: 2000 });

    session.scheduleClientReset(10);
    await waitFor(() => clientA.stopCalls === 1);

    const command = session.command({ movement: 'Continuous', pan: 0.5, tilt: 0 });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(created.length, 1, 'a new client must not be created while the old stop is in flight');

    gate.resolve();
    await command;

    assert.equal(created.length, 2);
    const clientB = created[1];
    assert.equal(clientB.calls.some(call => call.name === 'continuousMove'), true);
    assert.equal(clientB.stopCalls, 0);
    assert.ok(events.indexOf('stop:A') < events.indexOf('create:B'));
    await session.dispose();
});

test('an older reset timer cannot reconnect for stale settings or close the newer client', async () => {
    const storage = new FakeStorage();
    const connection = { ...connectionA };
    const clientA = new FakeClient('A', []);
    const clientB = new FakeClient('B', []);
    let connectionReads = 0;
    let created = 0;
    const session = new PtzSession({
        storage,
        getConnection: async () => {
            connectionReads++;
            return { ...connection };
        },
        getControllerOptions: () => controllerOptions,
        createClient: () => {
            created++;
            return created === 1 ? clientA : clientB;
        },
        console: { log() {}, warn() {}, error() {} },
        shouldRedetect: () => false,
    });

    await session.detect();
    assert.equal(created, 1);

    connection.host = '192.168.1.70';
    session.scheduleClientReset(30);
    connection.host = '192.168.1.80';
    session.scheduleClientReset(5);

    await waitFor(() => session.getState() === 'ready' && created === 2);
    const readsAfterReconnect = connectionReads;
    await new Promise(resolve => setTimeout(resolve, 40));

    assert.equal(session.getState(), 'ready');
    assert.equal(created, 2);
    assert.equal(connectionReads, readsAfterReconnect);
    assert.equal(clientB.closed, false);
    await session.dispose();
});

test('a reset timer that finds a reconnected ready client clears the reset flag', async () => {
    const { session } = createTestSession({ clients: [new FakeClient('A'), new FakeClient('B')] });
    await session.detect();
    session.scheduleClientReset(100);

    // Reconnect during the debounce without cancelling the reset timer.
    // detect(false) deliberately does not call cancelClientReset().
    (session as any).lastDetectionAt = undefined;
    await session.detect(false);
    assert.equal(session.getState(), 'ready');

    // Simulate a reset flag that is still set when the timer short-circuits.
    (session as any).resettingConnection = true;
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((session as any).resettingConnection, false);
    await session.dispose();
});

test('an unsupported-command failure performs a best-effort stop but keeps cached capability', async () => {
    const client = new FakeClient('A');
    const { session } = createTestSession({ clients: [client] });
    await session.detect();
    assert.equal(session.getPresetSource().length, 5);
    client.failRelative = new VigiError('The camera reports that PTZ is not supported.', 'camera', { code: -40106 });

    await assert.rejects(
        session.command({ movement: 'Relative', pan: 0.1, tilt: 0 }),
        /PTZ is not supported/,
    );
    assert.equal(client.stopCalls, 1);
    assert.equal(client.closed, true);
    // A single command-level -40106 must not wipe the camera capability or
    // preset list; the next command re-detects and can recover. Until that
    // re-verification succeeds cached preset ids stay hidden.
    assert.equal(session.getState(), 'unknown');
    assert.equal(session.isCachedUnsupported(), false);
    assert.equal(session.isConnectionTrusted(), false);
    assert.equal(session.getRawCapability()?.pan, true);
    assert.equal(session.getPresetSource().length, 0);
    assert.deepEqual(session.getScryptedCapabilities().presets, {});

    await session.command({ movement: 'Relative', pan: 0.1, tilt: 0 });
    assert.equal(session.getState(), 'ready');
    assert.equal(session.isConnectionTrusted(), true);
    assert.equal(session.getPresetSource().length, 5);
});

test('a lazy detection config failure keeps the unconfigured error kind', async () => {
    const storage = new FakeStorage();
    const session = new PtzSession({
        storage,
        getConnection: async () => {
            throw new VigiError('The VIGI host is not configured.', 'config');
        },
        getControllerOptions: () => controllerOptions,
        console: { log() {}, warn() {}, error() {} },
        shouldRedetect: () => false,
    });

    await assert.rejects(
        session.withController(controller => controller.refreshStatus()),
        (error: unknown) => error instanceof VigiError && error.kind === 'config',
    );
    assert.equal(session.getState(), 'unconfigured');
});

test('a status read transport failure closes and marks the connection for recovery', async () => {
    const client = new FakeClient('A');
    const { session } = createTestSession({ clients: [client] });
    await session.detect();
    client.failStatus = new VigiError('Camera went offline.', 'transport');

    await assert.rejects(
        session.withController(controller => controller.refreshStatus()),
        /offline/,
    );
    assert.equal(session.getState(), 'error');
    assert.equal(client.closed, true);
});

test('an interrupted detection does not leave the state on detecting', async () => {
    const gate = deferred<any>();
    const client = new FakeClient('A');
    client.getPtzConfig = async () => {
        client.calls.push({ name: 'getPtzConfig' });
        return gate.promise;
    };
    const { session } = createTestSession({ clients: [client] });

    const detection = session.detect();
    await waitFor(() => client.calls.some(call => call.name === 'getPtzConfig'));
    await session.closeClientAndController(false);
    gate.resolve(client.config);
    await detection;

    assert.notEqual(session.getState(), 'detecting');
    assert.equal(session.getState(), 'unknown');
});

test('a corrupt or old detection cache never prevents startup', async () => {
    const corrupt = new FakeStorage();
    corrupt.setItem(detectionCacheKey, '{not json');
    const first = createTestSession({ storage: corrupt, clients: [new FakeClient('A')] });
    assert.equal(corrupt.getItem(detectionCacheKey), undefined);
    await first.session.detect();
    assert.equal(first.session.getState(), 'ready');

    const old = new FakeStorage();
    old.setItem(detectionCacheKey, JSON.stringify({ version: 1, state: 'ready', presets: [] }));
    createTestSession({ storage: old, clients: [new FakeClient('B')] });
    assert.equal(old.getItem(detectionCacheKey), undefined);
});

test('an unsupported camera is cached and not retried by a plain detect call', async () => {
    const storage = new FakeStorage();
    const client = new FakeClient('no-ptz');
    client.failConfig = new VigiError('The camera reports that PTZ is not supported.', 'camera', { code: -40106 });
    const { session } = createTestSession({ storage, clients: [client] });
    await session.detect();

    assert.equal(session.getState(), 'unsupported');
    assert.equal(session.isCachedUnsupported(), true);
    const cache = cacheJson(storage);
    assert.equal(cache.state, 'unsupported');
    assert.deepEqual(cache.presets, []);
    assert.deepEqual(cache.tours, []);
    assert.equal(cache.parkConfigLoaded, false);

    const callsBefore = client.calls.length;
    await session.detect();
    assert.equal(client.calls.length, callsBefore);
});

test('session getters expose controller state, status text and optional errors', async () => {
    const { session } = createTestSession({ clients: [new FakeClient('A')] });
    assert.equal(session.getController(), undefined);
    assert.deepEqual(session.getScryptedCapabilities(), { pan: false, tilt: false, zoom: false, presets: {} });
    assert.equal(session.getRawCapability(), undefined);

    await session.detect();
    assert.ok(session.getController());
    assert.equal(session.getControllerCapability()?.pan, true);
    assert.equal(session.getDeviceInfo()?.model, 'VIGI C540-W');
    assert.deepEqual(session.getOptionalErrors(), []);

    session.setLastStatusText('pan 0.1');
    assert.equal(session.getLastStatusText(), 'pan 0.1');
    session.setLastErrorText('previous error');
    assert.equal(session.getLastErrorText(), 'previous error');
});

test('an unconfigured camera reports no capability and a config error', async () => {
    const session = new PtzSession({
        storage: new FakeStorage(),
        getConnection: async () => {
            throw new VigiError('The VIGI host is not configured.', 'config');
        },
        getControllerOptions: () => controllerOptions,
        console: { log() {}, warn() {}, error() {} },
        shouldRedetect: () => false,
    });
    await session.detect();
    assert.equal(session.getState(), 'unconfigured');
    assert.equal(session.getRawCapability(), undefined);
    assert.deepEqual(session.getScryptedCapabilities(), { pan: false, tilt: false, zoom: false, presets: {} });
});

test('controller options and home preset updates are applied to the live controller', async () => {
    const storage = new FakeStorage();
    storage.setItem(homePresetKey, '3');
    const { session } = createTestSession({ storage, clients: [new FakeClient('A')] });
    await session.detect();
    assert.equal(storage.getItem(homePresetKey), '3');

    session.setControllerOptions({ profile: 'custom', toggles: { presets: false } });
    assert.equal(session.getScryptedCapabilities().presets && Object.keys(session.getScryptedCapabilities().presets).length, 0);

    session.clearHomePreset();
    assert.equal(storage.getItem(homePresetKey), undefined);
});

test('a successful detection publishes cache state and a command clears the last error', async () => {
    let notifications = 0;
    const storage = new FakeStorage();
    const client = new FakeClient('A');
    const { session } = createTestSession({
        storage,
        clients: [client],
        onStateChanged: () => notifications++,
    });
    await session.detect();
    const cache = cacheJson(storage);
    assert.equal(cache.state, 'ready');
    assert.equal(cache.presets.length, 5);
    assert.equal(cache.tours.length, 1);
    assert.equal(cache.parkConfigLoaded, true);
    assert.ok(cache.fingerprint);

    session.setLastErrorText('old error');
    await session.command({ movement: 'Relative', pan: 0.1, tilt: 0 });
    assert.equal(session.getLastErrorText(), undefined);
    assert.ok(notifications > 0);
});

test('a failing command logs once when the error repeats', async () => {
    const logs: string[] = [];
    const client = new FakeClient('A');
    const { session } = createTestSession({
        clients: [client],
        log: (_level, message) => logs.push(message),
    });
    await session.detect();
    client.failRelative = new VigiError('The camera rejected the PTZ value.', 'camera', { code: -64302 });

    await assert.rejects(session.command({ movement: 'Relative', pan: 0.1, tilt: 0 }), /rejected the PTZ value/);
    await assert.rejects(session.command({ movement: 'Relative', pan: 0.2, tilt: 0 }), /rejected the PTZ value/);
    assert.equal(logs.filter(message => message.startsWith('TP-Link PTZ command failed')).length, 1);
});

test('detection logs the model, summary and verbose optional-read warnings', async () => {
    const logs: string[] = [];
    const client = new FakeClient('A');
    client.failPresets = new VigiError('preset read failed', 'transport');
    const { session } = createTestSession({
        clients: [client],
        verboseOptionalFailures: true,
        capabilitySummary: 'pan, tilt',
        log: (_level, message) => logs.push(message),
    });
    await session.detect();
    const detected = logs.find(message => message.startsWith('TP-Link PTZ detected'));
    assert.ok(detected);
    assert.match(detected, /VIGI C540-W/);
    assert.match(detected, /pan, tilt/);
    assert.equal(logs.filter(message => /optional reads failed/.test(message)).length, 1);
});

test('refreshStatus updates the formatted status text', async () => {
    const { session } = createTestSession({ clients: [new FakeClient('A')] });
    await session.detect();
    await session.refreshStatus();
    assert.match(session.getLastStatusText() || '', /pan 0\.250000 \(idle\)/);
});

test('manual retry closes the old client and detects with a fresh one', async () => {
    const events: string[] = [];
    const clientA = new FakeClient('A', events);
    const clientB = new FakeClient('B', events);
    const { session } = createTestSession({ clients: [clientA, clientB] });
    await session.detect();
    assert.equal(clientA.closed, false);

    await session.retryDetection();
    assert.equal(clientA.closed, true);
    assert.equal(session.getState(), 'ready');
    assert.ok(events.indexOf('close:A') >= 0);
});

test('a command failure re-detects only when re-detection is enabled', async () => {
    const disabled = new FakeClient('disabled');
    const disabledSession = createTestSession({ clients: [disabled], redetect: false });
    await disabledSession.session.detect();
    disabled.failRelative = new VigiError('Camera went offline.', 'transport');
    await assert.rejects(disabledSession.session.command({ movement: 'Relative', pan: 0.1, tilt: 0 }));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(disabledSession.session.getState(), 'error');

    const enabled = new FakeClient('enabled');
    const enabledSession = createTestSession({ clients: [enabled, new FakeClient('enabled-2')], redetect: true, redetectDelayMs: 1000 });
    await enabledSession.session.detect();
    enabled.failRelative = new VigiError('Camera went offline.', 'transport');
    await assert.rejects(enabledSession.session.command({ movement: 'Relative', pan: 0.1, tilt: 0 }));
    await waitFor(() => enabledSession.session.getState() === 'ready', 2500);
});

test('an error state does not create a new client for every command', async () => {
    let created = 0;
    const storage = new FakeStorage();
    const failing = new FakeClient('failing');
    failing.failConfig = new VigiError('VIGI login failed', 'auth', { code: -40401 });
    const session = new PtzSession({
        storage,
        getConnection: async () => connectionA,
        getControllerOptions: () => controllerOptions,
        createClient: () => {
            created++;
            return failing;
        },
        console: { log() {}, warn() {}, error() {} },
        shouldRedetect: () => false,
    });
    await session.detect();
    assert.equal(session.getState(), 'error');

    for (let index = 0; index < 3; index++)
        await assert.rejects(session.command({ movement: 'Relative', pan: 0.1, tilt: 0 }));
    assert.equal(created, 1);
});

test('connection hint and storage failures are tolerated', async () => {
    const storage = new FakeStorage();
    storage.setItem = () => {
        throw new Error('storage unavailable');
    };
    storage.removeItem = () => {
        throw new Error('storage unavailable');
    };
    const session = new PtzSession({
        storage,
        getConnection: async () => connectionA,
        getControllerOptions: () => controllerOptions,
        createClient: () => new FakeClient('A'),
        console: { log() {}, warn() {}, error() {} },
        getConnectionHint: () => {
            throw new Error('hint unavailable');
        },
        shouldRedetect: () => false,
    });
    await session.detect();
    assert.equal(session.getState(), 'ready');
    session.bumpPasswordEpoch();
    session.clearHomePreset();
});

test('dispose during a slow connection read does not create a client', async () => {
    const gate = deferred<SessionConnection>();
    let created = 0;
    const session = new PtzSession({
        storage: new FakeStorage(),
        getConnection: () => gate.promise,
        getControllerOptions: () => controllerOptions,
        createClient: () => {
            created++;
            return new FakeClient('A');
        },
        console: { log() {}, warn() {}, error() {} },
        shouldRedetect: () => false,
    });
    const detection = session.detect();
    await session.dispose();
    gate.resolve(connectionA);
    await detection;
    assert.equal(created, 0);
});

test('dispose stops an active continuous move and is idempotent', async () => {
    const client = new FakeClient('A');
    const { session } = createTestSession({ clients: [client] });
    await session.detect();
    await session.command({ movement: 'Continuous', pan: 0.5, tilt: 0, timeout: 2000 });
    await session.dispose();
    await session.dispose();
    assert.equal(client.stopCalls, 1);
    assert.equal(client.closed, true);
    assert.equal(session.getState(), 'ready');
});

test('cached preset names are kept when a recreated controller cannot read presets', async () => {
    const storage = new FakeStorage();
    const first = createTestSession({ storage, clients: [new FakeClient('A')] });
    await first.session.detect();
    assert.equal(first.session.getPresetSource().length, 5);

    const offlinePresets = new FakeClient('B');
    offlinePresets.failPresets = new VigiError('preset read failed', 'transport');
    const second = createTestSession({ storage, clients: [offlinePresets] });
    await second.session.detect(true);

    assert.equal(second.session.getState(), 'ready');
    assert.equal(second.session.getPresetSource().length, 5);
    assert.equal(second.session.getPresetSource()[0].name, 'Alpha Point');
    assert.equal(second.session.getScryptedCapabilities().presets['1'], 'Alpha Point');
    assert.equal(second.session.getOptionalErrors().some(entry => entry.startsWith('presets:')), true);
});

test('a plain detection shortly after a successful run does not reconnect', async () => {
    const client = new FakeClient('A');
    const { session } = createTestSession({ clients: [client] });
    await session.detect();
    const calls = client.calls.length;
    await session.detect();
    assert.equal(client.calls.length, calls);
    assert.ok((session.getLastDetectionAt() || 0) > 0);
});

test('a throwing state-change callback cannot break detection or commands', async () => {
    const { session } = createTestSession({
        clients: [new FakeClient('A')],
        onStateChanged: () => {
            throw new Error('UI listener failed');
        },
    });
    await session.detect();
    assert.equal(session.getState(), 'ready');
    await session.command({ movement: 'Relative', pan: 0.1, tilt: 0 });
    assert.equal(session.getState(), 'ready');
});

test('a changed connection is detected by fingerprint even without a host hint', async () => {
    const storage = new FakeStorage();
    await createTestSession({ storage, clients: [new FakeClient('A')] }).session.detect();

    const changed = new FakeClient('B');
    changed.failPresets = new VigiError('preset read failed', 'transport');
    const second = createTestSession({
        storage,
        connection: { ...connectionA, host: '192.168.1.90' },
        clients: [changed],
    });
    await second.session.detect(true);
    assert.equal(second.session.getState(), 'ready');
    assert.equal(second.session.getPresetSource().length, 0);
    assert.deepEqual(cacheJson(storage).connection, { host: '192.168.1.90', port: 443, username: 'admin' });
});

test('a version-2 cache without a fingerprint is treated as untrusted', async () => {
    const storage = new FakeStorage();
    storage.setItem(detectionCacheKey, JSON.stringify({
        version: 2,
        state: 'ready',
        presets: [{ id: '1', name: 'Old camera', readOnly: false }],
    }));
    const client = new FakeClient('B');
    client.failPresets = new VigiError('preset read failed', 'transport');
    const { session } = createTestSession({ storage, clients: [client] });
    await session.detect(true);
    assert.equal(session.getPresetSource().length, 0);
    assert.equal(session.getScryptedCapabilities().presets['1'], undefined);
});

test('a connection-scope invalidation closes the old client before a command reconnects', async () => {
    const events: string[] = [];
    const clientA = new FakeClient('A', events);
    const clientB = new FakeClient('B', events);
    const connection = { ...connectionA };
    let created = 0;
    const session = new PtzSession({
        storage: new FakeStorage(),
        getConnection: async () => ({ ...connection }),
        getControllerOptions: () => controllerOptions,
        createClient: () => {
            const client = ++created === 1 ? clientA : clientB;
            events.push(`create:${client.name}`);
            return client;
        },
        console: { log() {}, warn() {}, error() {} },
        shouldRedetect: () => false,
    });
    await session.detect();
    assert.equal(created, 1);

    connection.host = '192.168.1.95';
    session.invalidateConnectionScope();
    assert.equal(session.getController(), undefined);
    assert.equal(session.getRawCapability(), undefined);

    await session.command({ movement: 'Relative', pan: 0.1, tilt: 0 });
    assert.equal(created, 2);
    assert.equal(clientA.closed, true);
    assert.equal(clientB.calls.some(call => call.name === 'relativeMove'), true);
    assert.equal(clientA.stopCalls, 1);
    assert.ok(events.indexOf('stop:A') < events.indexOf('create:B'));
});

test('an auth-like camera command failure closes the client and marks an auth error', async () => {
    const client = new FakeClient('A');
    const { session } = createTestSession({ clients: [client], redetect: false });
    await session.detect();
    client.failRelative = new VigiError('Camera request failed (error_code -40401).', 'camera', { code: -40401 });

    await assert.rejects(session.command({ movement: 'Relative', pan: 0.1, tilt: 0 }));
    assert.equal(session.getState(), 'error');
    assert.equal(client.closed, true);
    await assert.rejects(
        session.command({ movement: 'Relative', pan: 0.1, tilt: 0 }),
        (error: unknown) => error instanceof VigiError && error.kind === 'auth',
    );
});

test('a storage read failure still allows detection and a fresh fingerprint', async () => {
    const client = new FakeClient('A');
    const session = new PtzSession({
        storage: {
            getItem: () => {
                throw new Error('storage read failed');
            },
            setItem: () => {
                throw new Error('storage write failed');
            },
            removeItem: () => {
                throw new Error('storage remove failed');
            },
        },
        getConnection: async () => connectionA,
        getControllerOptions: () => controllerOptions,
        createClient: () => client,
        console: { log() {}, warn() {}, error() {} },
        shouldRedetect: () => false,
    });
    await session.detect();
    assert.equal(session.getState(), 'ready');
    assert.equal(session.getPresetSource().length, 5);
    assert.ok((session.getLastDetectionAt() || 0) > 0);
});

test('cached preset/tour/park values are hidden until the connection is verified', async () => {
    const storage = new FakeStorage();
    await createTestSession({ storage, clients: [new FakeClient('A')] }).session.detect();
    storage.setItem(homePresetKey, '3');

    const clientB = new FakeClient('B');
    const stale = createTestSession({
        storage,
        connection: { ...connectionA, host: '192.168.1.62' },
        clients: [clientB],
    });
    // No hint, no detection: the cache still belongs to camera A.
    assert.equal(stale.session.getPresetSource().length, 0);
    assert.equal(stale.session.getTourSource().length, 0);
    assert.equal(stale.session.getParkConfig(), undefined);
    assert.equal(stale.session.isParkConfigLoaded(), false);
    assert.equal(stale.session.canSavePark(), false);
    assert.throws(() => stale.session.assertParkReadyForSave(), /current connection/);
    assert.deepEqual(stale.session.getScryptedCapabilities().presets, {});
    // Capability booleans may remain for a non-actionable cached display.
    assert.equal(stale.session.getRawCapability()?.pan, true);
});

test('a stale preset id is not sent until the new connection is detected', async () => {
    const storage = new FakeStorage();
    await createTestSession({ storage, clients: [new FakeClient('A')] }).session.detect();

    const clientB = new FakeClient('B');
    clientB.failPresets = new VigiError('preset read failed', 'transport');
    const stale = createTestSession({
        storage,
        connection: { ...connectionA, host: '192.168.1.63' },
        clients: [clientB],
    });
    // No hint and auto-detect off: the stale id from A must not be sent until
    // the command's detection verifies B's own list. B's read fails, so the
    // numeric id must not fall through.
    await assert.rejects(
        stale.session.command({ movement: 'Preset', preset: '3' }),
        /preset list is unavailable|not in the current camera preset list/,
    );
    assert.equal(clientB.calls.some(call => call.name === 'gotoPreset'), false);
    assert.equal(stale.session.getPresetSource().length, 0);
    assert.equal(stale.session.getScryptedCapabilities().presets['3'], undefined);
});

test('Save Park refuses a previous camera cache and uses the detected values after reconnect', async () => {
    const storage = new FakeStorage();
    await createTestSession({ storage, clients: [new FakeClient('A')] }).session.detect();
    const staleEdits = { enabled: false, parkTime: 30, actionMode: 'preset', actionId: 1 };

    // B advertises park but its park-config read fails. The cached A config and
    // plugin defaults must not authorize a write.
    const withoutPark = new FakeClient('B-no-park');
    withoutPark.omitParkConfig = true;
    withoutPark.failParkConfig = new VigiError('park read failed', 'transport');
    const blocked = createTestSession({
        storage,
        connection: { ...connectionA, host: '192.168.1.64' },
        clients: [withoutPark],
    });
    assert.equal(blocked.session.canSavePark(), false);
    assert.throws(() => blocked.session.assertParkReadyForSave(), /current connection/);
    await assert.rejects(
        blocked.session.withController(controller => {
            const config = blocked.session.parkConfigForSave(controller, staleEdits);
            return controller.savePark(config);
        }),
        /park configuration has not been read/,
    );
    assert.equal(withoutPark.calls.some(call => call.name === 'setParkConfig'), false);

    // B returns its own park config. The payload comes from B, not from A's
    // cached values or from the settings placeholders.
    const withPark = new FakeClient('B');
    withPark.config.park_config = {
        enabled: '1',
        park_time: '15',
        action_mode: 'preset',
        action_id: '2',
        type: 'index',
    };
    const loaded = createTestSession({
        storage,
        connection: { ...connectionA, host: '192.168.1.64' },
        clients: [withPark],
    });
    await loaded.session.detect(true);
    const config = await loaded.session.withController(async controller =>
        loaded.session.parkConfigForSave(controller, staleEdits));
    assert.deepEqual(config, {
        enabled: true,
        parkTime: 15,
        actionMode: 'preset',
        actionId: 2,
        type: 'index',
    });
});

test('one dirty park field does not authorize defaults for the rest', async () => {
    const client = new FakeClient('A');
    client.omitParkConfig = true;
    client.failParkConfig = new VigiError('park read failed', 'transport');
    const { session } = createTestSession({ clients: [client] });
    await session.detect();
    assert.equal(session.getState(), 'ready');

    session.markParkDirty('parkTime');
    assert.equal(session.canSavePark(), false);
    assert.throws(() => session.assertParkReadyForSave(), /current connection/);

    session.markParkDirty(['enabled', 'actionMode', 'actionId']);
    assert.equal(session.canSavePark(), true);
    const config = await session.withController(async controller =>
        session.parkConfigForSave(controller, { enabled: true, parkTime: 45, actionMode: 'preset', actionId: 2 }));
    assert.deepEqual(config, {
        enabled: true,
        parkTime: 45,
        actionMode: 'preset',
        actionId: 2,
        type: 'id',
    });
});

test('park save preserves a detected mode/type it does not coerce', async () => {
    const client = new FakeClient('A');
    client.config.park_config = {
        enabled: '0',
        park_time: '100',
        action_mode: 'scan',
        action_id: '3',
        type: 'index',
    };
    client.config.capability.park_support_mode_list = ['preset', 'tour', 'scan'];
    const { session } = createTestSession({ clients: [client] });
    await session.detect();
    const config = await session.withController(async controller =>
        session.parkConfigForSave(controller, { enabled: false, parkTime: 30, actionMode: 'preset', actionId: 1 }));
    assert.equal(config.actionMode, 'scan');
    assert.equal(config.type, 'index');
    assert.equal(config.parkTime, 100);
    assert.equal(config.actionId, 3);
});

test('a successful delete updates the cached list even when the refresh fails', async () => {
    const storage = new FakeStorage();
    const client = new FakeClient('A');
    const { session } = createTestSession({ storage, clients: [client] });
    await session.detect();
    assert.equal(session.getPresetSource().length, 5);

    client.failPresets = new VigiError('refresh failed', 'transport');
    await session.withController(controller => controller.deletePreset('3'));
    assert.equal(session.getPresetSource().some(preset => preset.id === '3'), false);
    assert.equal(cacheJson(storage).presets.some((preset: any) => preset.id === '3'), false);
});

test('tour stop/pause works through the session when the profile disables tours', async () => {
    const client = new FakeClient('A');
    const { session } = createTestSession({
        clients: [client],
        controllerOptions: { profile: 'pan-tilt' },
    });
    await session.detect();
    await assert.rejects(
        session.withController(controller => controller.operateTour(1, 'start')),
        /Tours are disabled/,
    );
    await session.withController(controller => controller.operateTour(1, 'stop'));
    await session.withController(controller => controller.operateTour(1, 'pause'));
    const actions = client.calls
        .filter(call => call.name === 'operateTour')
        .map(call => call.args.action);
    assert.deepEqual(actions, ['stop', 'pause']);
});

test('disabling the profile through the session stops an active move', async () => {
    const client = new FakeClient('A');
    const { session } = createTestSession({
        clients: [client],
        controllerOptions: { continuousTimeoutMs: 5000, stopGraceMs: 0 },
    });
    await session.detect();
    await session.command({ movement: 'Continuous', pan: 0.5, tilt: 0 });
    session.setControllerOptions({ profile: 'disabled' });
    await waitFor(() => client.stopCalls === 1);
    assert.equal(client.stopCalls, 1);
});

test('a settings change drops cache trust before the reconnect completes', async () => {
    const storage = new FakeStorage();
    const client = new FakeClient('A');
    const { session } = createTestSession({ storage, clients: [client] });
    await session.detect();
    assert.equal(session.isConnectionTrusted(), true);
    assert.equal(session.getPresetSource().length, 5);

    session.scheduleClientReset(1000);
    assert.equal(session.isConnectionTrusted(), false);
    assert.equal(session.getPresetSource().length, 0);
    assert.equal(session.canSavePark(), false);
    await session.dispose();
});

test('cached preset names are not published when the profile disables presets', async () => {
    const storage = new FakeStorage();
    await createTestSession({ storage, clients: [new FakeClient('A')] }).session.detect();

    const second = createTestSession({
        storage,
        clients: [new FakeClient('A2')],
        controllerOptions: { profile: 'pan-tilt' },
    });
    await second.session.detect(true);
    assert.equal(second.session.getState(), 'ready');
    assert.equal(second.session.getRawCapability()?.presets, true);
    assert.equal(second.session.getPresetSource().length, 0);
    assert.deepEqual(second.session.getScryptedCapabilities().presets, {});
});

test('an explicit-id save with an unknown preset list still appears in the session source', async () => {
    const client = new FakeClient('A');
    client.failPresets = new VigiError('preset read failed', 'transport');
    const { session } = createTestSession({ clients: [client] });
    await session.detect();
    assert.equal(session.getPresetSource().length, 0);

    await session.withController(controller => controller.savePreset('Explicit', 9));
    assert.equal(session.getPresetSource().some(preset => preset.id === '9'), true);
});

test('a pan-tilt profile hides cached preset/tour names for a same-camera offline failure', async () => {
    const storage = new FakeStorage();
    await createTestSession({ storage, clients: [new FakeClient('A')] }).session.detect();

    const offline = new FakeClient('offline');
    offline.failConfig = new VigiError('Camera went offline.', 'transport');
    const second = createTestSession({
        storage,
        clients: [offline],
        controllerOptions: { profile: 'pan-tilt' },
    });
    await second.session.detect(true);

    assert.equal(second.session.getState(), 'error');
    // The raw cache still says the camera supports presets/tours, but the
    // selected profile disables them; cached lists must obey the profile.
    assert.equal(second.session.getCachedRawCapability()?.presets, true);
    assert.equal(second.session.getPresetSource().length, 0);
    assert.equal(second.session.getTourSource().length, 0);
    assert.deepEqual(second.session.getScryptedCapabilities().presets, {});
});

test('a cached park config with no current controller cannot authorize Save Park', async () => {
    const storage = new FakeStorage();
    await createTestSession({ storage, clients: [new FakeClient('A')] }).session.detect();

    const offline = new FakeClient('offline');
    offline.failConfig = new VigiError('Camera went offline.', 'transport');
    const second = createTestSession({ storage, clients: [offline] });
    await second.session.detect(true);
    assert.equal(second.session.getState(), 'error');
    assert.equal(second.session.getParkConfig()?.parkTime, 600);

    // Even with trust retained for the same connection, a cached park config
    // alone must not authorize a write once the controller is gone.
    await second.session.closeClientAndController(false);
    assert.equal(second.session.isConnectionTrusted(), true);
    assert.equal(second.session.isParkConfigLoaded(), true);
    assert.equal(second.session.canSavePark(), false);
    assert.throws(() => second.session.assertParkReadyForSave(), /current connection/);
});

test('connection invalidation clears preset/tour selections that belong to the old camera', async () => {
    const storage = new FakeStorage();
    const { session } = createTestSession({ storage, clients: [new FakeClient('A')] });
    await session.detect();
    for (const [key, value] of [
        ['deletePreset', '2'],
        ['renamePreset', '3'],
        ['presetId', '4'],
        ['tourSelection', '1'],
        ['tourId', '2'],
    ])
        storage.setItem(key, value);

    session.invalidateConnectionScope();
    for (const key of ['deletePreset', 'renamePreset', 'presetId', 'tourSelection', 'tourId'])
        assert.equal(storage.getItem(key), undefined, `${key} must be cleared`);
});

test('a gated retry hides cached ids and rejects stale preset/write actions before the new camera is verified', async () => {
    const gate = deferred();
    const events: string[] = [];
    const clientA = new FakeClient('A', events);
    clientA.stopGate = gate.promise;
    const clientB = new FakeClient('B', events);
    const { session } = createTestSession({ clients: [clientA, clientB] });
    await session.detect();
    assert.equal(session.getPresetSource().length, 5);
    assert.equal(session.isConnectionTrusted(), true);

    const retry = session.retryDetection();
    await waitFor(() => clientA.stopCalls === 1);

    // The old client's stop is still in flight, but trust is already false.
    assert.equal(session.isConnectionTrusted(), false);
    assert.equal(session.getPresetSource().length, 0);
    assert.equal(session.getTourSource().length, 0);
    assert.deepEqual(session.getScryptedCapabilities().presets, {});
    assert.throws(() => session.assertCameraWriteReady(), /not verified|not ready/);
    await assert.rejects(
        session.command({ movement: 'Preset', preset: '3' }),
        /being re-verified/,
    );
    await assert.rejects(
        session.withController(controller => controller.deletePreset('3')),
        /being re-verified/,
    );

    gate.resolve();
    await retry;
    assert.equal(session.getState(), 'ready');
    assert.equal(session.getPresetSource().length, 5);
    // The rejected stale actions must not have reached the new camera.
    assert.equal(clientB.calls.some(call => call.name === 'gotoPreset'), false);
    assert.equal(clientB.calls.some(call => call.name === 'removePreset'), false);
});

test('a retry during an in-flight detection cannot let the old run restore trust', async () => {
    const configGate = deferred();
    const stopGate = deferred();
    const clientA = new FakeClient('A');
    clientA.ptzConfigGate = configGate.promise;
    clientA.stopGate = stopGate.promise;
    const clientB = new FakeClient('B');
    const { session } = createTestSession({ clients: [clientA, clientB] });

    const initial = session.detect();
    await waitFor(() => clientA.calls.some(call => call.name === 'getPtzConfig'));

    const retry = session.retryDetection();
    assert.equal(session.isConnectionTrusted(), false);
    assert.equal(session.getPresetSource().length, 0);

    // The old detection completes successfully while the retry is waiting.
    configGate.resolve();
    await initial;
    await waitFor(() => clientA.stopCalls === 1);
    // The retired detection must not have restored trust.
    assert.equal(session.isConnectionTrusted(), false);
    assert.equal(session.getPresetSource().length, 0);
    assert.deepEqual(session.getScryptedCapabilities().presets, {});

    stopGate.resolve();
    await retry;
    assert.equal(session.getState(), 'ready');
    assert.equal(session.isConnectionTrusted(), true);
    assert.equal(session.getPresetSource().length, 5);
    assert.equal(clientB.calls.some(call => call.name === 'gotoPreset'), false);
});

test('camera-write readiness requires a verified ready controller', async () => {
    const { session } = createTestSession({ clients: [new FakeClient('A')] });
    assert.throws(() => session.assertCameraWriteReady(), /not verified/);

    await session.detect();
    session.assertCameraWriteReady();

    const offline = new FakeClient('offline');
    offline.failConfig = new VigiError('Camera went offline.', 'transport');
    const failed = createTestSession({ clients: [offline] });
    await failed.session.detect();
    assert.throws(() => failed.session.assertCameraWriteReady(), /not ready|not verified/);
});

test('a queued command does not run after its controller was closed', async () => {
    const gate = deferred();
    const clientA = new FakeClient('A');
    clientA.relativeGate = gate.promise;
    const { session } = createTestSession({ clients: [clientA, new FakeClient('B')] });
    await session.detect();

    const first = assert.rejects(session.command({ movement: 'Relative', pan: 0.1, tilt: 0 }), /connection changed/);
    await waitFor(() => clientA.calls.filter(call => call.name === 'relativeMove').length === 1);
    const second = session.command({ movement: 'Relative', pan: 0.2, tilt: 0 });
    const closing = session.closeClientAndController(false);

    gate.resolve();
    await first;
    await assert.rejects(second, /connection changed/);
    await closing;
    assert.equal(clientA.calls.filter(call => call.name === 'relativeMove').length, 1);
});

for (const kind of ['transport', 'auth', 'unsupported'] as const) {
    test(`a retired status read's ${kind} failure cannot stop or poison the replacement connection`, async t => {
        const a = new FakeClient('A');
        const b = new FakeClient('B');
        const { session, storage } = createTestSession({ clients: [a, b] });
        t.after(() => session.dispose());
        await session.detect();
        const gate = deferred<any>();
        a.getPtzStatus = () => gate.promise;
        const failure = new VigiError('late A failure', kind);
        const read = assert.rejects(session.refreshStatus(), error => error === failure);
        await new Promise(resolve => setImmediate(resolve));
        await session.retryDetection();
        const cache = storage.getItem(detectionCacheKey);
        session.setLastErrorText('B owns this error');
        gate.reject(failure);
        await read;
        assert.equal(session.getState(), 'ready');
        assert.equal(session.getLastErrorText(), 'B owns this error');
        assert.equal(storage.getItem(detectionCacheKey), cache);
        assert.equal(b.closed, false);
        assert.equal(b.stopCalls, 0);
    });
}

test('a retired successful status read cannot publish old status or clear the new connection error', async t => {
    const a = new FakeClient('A');
    const b = new FakeClient('B');
    const { session, storage } = createTestSession({ clients: [a, b] });
    t.after(() => session.dispose());
    await session.detect();
    const gate = deferred<any>();
    a.getPtzStatus = () => gate.promise;
    const read = assert.rejects(session.refreshStatus(), /connection changed/);
    await new Promise(resolve => setImmediate(resolve));
    await session.retryDetection();
    session.setLastStatusText('B status');
    session.setLastErrorText('B error');
    const cache = storage.getItem(detectionCacheKey);
    gate.resolve({ position_pan: '-1', status_pan: 'moving' });
    await read;
    assert.equal(session.getLastStatusText(), 'B status');
    assert.equal(session.getLastErrorText(), 'B error');
    assert.equal(storage.getItem(detectionCacheKey), cache);
    assert.equal(b.closed, false);
});

test('a retired movement failure cannot close a replacement controller', async t => {
    const gate = deferred();
    const a = new FakeClient('A');
    a.relativeGate = gate.promise;
    const b = new FakeClient('B');
    const { session } = createTestSession({ clients: [a, b] });
    t.after(() => session.dispose());
    await session.detect();
    const move = assert.rejects(session.command({ movement: 'Relative', pan: 0.1 }), /late movement/);
    await waitFor(() => a.calls.some(call => call.name === 'relativeMove'));
    await session.retryDetection();
    gate.reject(new VigiError('late movement', 'transport'));
    await move;
    assert.equal(session.getState(), 'ready');
    assert.equal(session.getLastErrorText(), undefined);
    assert.equal(b.closed, false);
    assert.equal(b.stopCalls, 0);
});

test('connection invalidation while an absolute status read is in flight prevents dispatch', async t => {
    const a = new FakeClient('A');
    const stop = deferred();
    a.stopGate = stop.promise;
    const { session } = createTestSession({ clients: [a] });
    t.after(() => session.dispose());
    t.after(() => stop.resolve());
    await session.detect();
    const status = deferred<any>();
    let reading = false;
    a.getPtzStatus = () => {
        reading = true;
        return status.promise;
    };
    const move = assert.rejects(session.command({ movement: 'Absolute', pan: 0.4 }), /connection changed/);
    await waitFor(() => reading);
    session.scheduleClientReset(5000);
    status.resolve(fixture.status);
    await move;
    assert.equal(a.calls.some(call => call.name === 'absoluteMove'), false);
    assert.equal(session.getLastErrorText(), undefined);
    stop.resolve();
});

test('a reset whose connection resolution fails clears resettingConnection', async t => {
    let reads = 0;
    const { session } = createTestSession({
        getConnection: async () => {
            reads++;
            throw new VigiError('missing host', 'config');
        },
    });
    t.after(() => session.dispose());
    session.scheduleClientReset(1);
    await waitFor(() => session.getState() === 'unconfigured');
    assert.equal(reads, 1);
    assert.equal((session as any).resettingConnection, false);
    assert.equal(session.getLastErrorText(), 'missing host');
});

test('an older reset completion does not clear a newer reset flag', async t => {
    const connection = deferred<SessionConnection>();
    let reading = false;
    const { session } = createTestSession({
        getConnection: () => {
            reading = true;
            return connection.promise;
        },
    });
    t.after(() => session.dispose());
    session.scheduleClientReset(1);
    await waitFor(() => reading);
    session.scheduleClientReset(5000);
    connection.reject(new VigiError('old settings failed', 'config'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((session as any).resettingConnection, true);
});

test('release-stop does not log in without a controller and bypasses a disabled movement mode', async t => {
    const a = new FakeClient('A');
    const { session } = createTestSession({ clients: [a], controllerOptions: { profile: 'custom' } });
    t.after(() => session.dispose());
    await session.command({ movement: 'Continuous', pan: 0 });
    assert.equal(a.calls.length, 0);
    await session.detect();
    await session.command({ movement: 'Continuous', pan: 0.5 });
    session.setControllerOptions({ toggles: { continuous: false } });
    await session.command({ movement: 'Continuous', pan: 0 });
    assert.equal(a.stopCalls, 1);
});
