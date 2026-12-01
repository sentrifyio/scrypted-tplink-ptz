import assert from 'node:assert/strict';
import test from 'node:test';
import { detectionCacheVersion, sanitizeDetectionCache } from '../src/ptz-cache';

const valid = {
    version: detectionCacheVersion,
    fingerprint: 'abc123',
    connection: { host: '192.168.1.50', port: 443, username: 'admin' },
    parkConfigLoaded: true,
    rawCapability: {
        position_pan_range: ['-1.000000', '1.000000'],
        position_tilt_range: ['-1.000000', '1.000000'],
    },
    presets: [
        { id: '1', name: 'Alpha Point', readOnly: false },
        null,
        { id: 'bad' },
    ],
    tours: [
        { id: 1, name: 'Patrol 1', status: 'idle' },
        null,
        { id: -1, name: 'bad' },
    ],
    parkConfig: { enabled: '0', park_time: '600', action_mode: 'tour', action_id: '1', type: 'id' },
    deviceInfo: { model: 'VIGI C540-W', firmware: '2.2.3' },
    detectedAt: 1_700_000_000_000,
    state: 'ready',
};

test('valid detection cache is preserved and null entries are filtered', () => {
    const cache = sanitizeDetectionCache(valid);
    assert.ok(cache);
    assert.equal(cache?.version, detectionCacheVersion);
    assert.deepEqual(cache?.presets, [{ id: '1', name: 'Alpha Point', readOnly: false }]);
    assert.deepEqual(cache?.tours, [{ id: 1, name: 'Patrol 1', status: 'idle' }]);
    assert.equal(cache?.parkConfig?.parkTime, 600);
    assert.equal(cache?.parkConfigLoaded, true);
    assert.equal(cache?.fingerprint, 'abc123');
    assert.deepEqual(cache?.connection, { host: '192.168.1.50', port: 443, username: 'admin' });
    assert.equal(cache?.deviceInfo?.model, 'VIGI C540-W');
    assert.equal(cache?.detectedAt, 1_700_000_000_000);
    assert.equal(cache?.state, 'ready');
});

test('old, malformed or unversioned caches are rejected', () => {
    assert.equal(sanitizeDetectionCache(null), undefined);
    assert.equal(sanitizeDetectionCache('bad'), undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, version: 0 }), undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, version: 1 }), undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, state: 'weird' }), undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, rawCapability: 'bad' })?.rawCapability, undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, detectedAt: 'bad' })?.detectedAt, undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, detectedAt: Number.NaN })?.detectedAt, undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, connection: { host: 'x', port: 0, username: 'a' } })?.connection, undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, connection: 'bad' })?.connection, undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, fingerprint: 4 })?.fingerprint, undefined);
    assert.equal(sanitizeDetectionCache({ ...valid, parkConfig: undefined, parkConfigLoaded: true })?.parkConfigLoaded, false);
});

test('a cached parsed park config survives and a partial one stays unloaded', () => {
    // This is the shape writeDetectionCache() persists (parsed camelCase).
    const cache = sanitizeDetectionCache({
        ...valid,
        parkConfig: {
            enabled: true,
            parkTime: 15,
            actionMode: 'preset',
            actionId: 2,
            type: 'index',
        },
        parkConfigLoaded: true,
    });
    assert.deepEqual(cache?.parkConfig, {
        enabled: true,
        parkTime: 15,
        actionMode: 'preset',
        actionId: 2,
        type: 'index',
    });
    assert.equal(cache?.parkConfigLoaded, true);

    const partial = sanitizeDetectionCache({
        ...valid,
        parkConfig: { enabled: true },
        parkConfigLoaded: true,
    });
    assert.equal(partial?.parkConfig, undefined);
    assert.equal(partial?.parkConfigLoaded, false);
});

test('a cache with null presets/tours does not throw', () => {
    const cache = sanitizeDetectionCache({
        ...valid,
        presets: [null],
        tours: [null],
        deviceInfo: 'bad',
    });
    assert.ok(cache);
    assert.deepEqual(cache?.presets, []);
    assert.deepEqual(cache?.tours, []);
    assert.equal(cache?.deviceInfo, undefined);
});

test('preset positions and tour recurrence survive cache sanitization', () => {
    const cache = sanitizeDetectionCache({
        ...valid,
        presets: [
            { id: '2', name: 'Foxtrot Point', readOnly: true, positionPan: '0.1', positionTilt: '0.2', positionZoom: '3' },
            { id: 3, name: 'numeric-id-is-dropped' },
        ],
        tours: [
            { id: 2, name: 'Night', status: 'idle', recurringTimes: 4, recurringDuration: 60000, index: 1 },
            { id: 0, name: 'invalid' },
            { id: 1.5, name: 'fractional' },
        ],
        deviceInfo: {},
    });
    assert.ok(cache);
    assert.deepEqual(cache?.presets, [
        { id: '2', name: 'Foxtrot Point', readOnly: true, positionPan: '0.1', positionTilt: '0.2', positionZoom: '3' },
    ]);
    assert.deepEqual(cache?.tours, [
        { id: 2, name: 'Night', status: 'idle', recurringTimes: 4, recurringDuration: 60000, index: 1 },
    ]);
    assert.deepEqual(cache?.deviceInfo, {});
});
