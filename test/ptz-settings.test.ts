import assert from 'node:assert/strict';
import test from 'node:test';
import {
    cameraWriteGateMessage,
    cameraWriteKeys,
    cameraWriteNotReadyMessage,
    isCameraWriteKey,
    isStorageOnlySetting,
    profileChoices,
    profileFromLabel,
    profileLabels,
} from '../src/ptz-settings';
import {
    detectCameraConnection,
    formatStatus,
    parkSettingsFromConfig,
    parseRtspUrl,
    parseTourControlId,
    resolveConnectionSettings,
    splitHostPort,
} from '../src/ptz-utils';
import { VigiError } from '../src/vigi-error';

test('profile labels round-trip and unknown values fall back to auto', () => {
    for (const label of profileChoices) {
        const profile = profileFromLabel(label);
        assert.equal(profileLabels[profile], label);
    }
    assert.equal(profileFromLabel('unknown'), 'auto');
    assert.equal(profileFromLabel(undefined), 'auto');
});

test('all camera write actions are explicitly gated', () => {
    for (const key of [
        'savePreset',
        'deletePresetButton',
        'renamePresetButton',
        'applyTour',
        'saveTour',
        'savePark',
        'quickPark',
        'calibrate',
    ]) {
        assert.equal(isCameraWriteKey(key), true, `${key} must be gated`);
    }

    for (const key of [
        'retryDetection',
        'statusRefresh',
        'profile',
        'enablePan',
        'defaultSpeed',
        'host',
        'verboseLogging',
        'allowCameraWrites',
        'applyTourControl',
        'tourId',
    ]) {
        assert.equal(isCameraWriteKey(key), false, `${key} must not be gated`);
    }

    assert.equal(cameraWriteKeys.size, 8);
    for (const key of cameraWriteKeys)
        assert.equal(isStorageOnlySetting(key), false);
    for (const key of [
        'allowCameraWrites',
        'presetName',
        'presetId',
        'parkEnabled',
        'parkTime',
        'parkMode',
        'parkActionId',
        'tourSelection',
        'tourId',
        'tourControlAction',
        'tourName',
    ])
        assert.equal(isStorageOnlySetting(key), true);
    assert.equal(isStorageOnlySetting('detectionCache'), false);
    assert.match(cameraWriteGateMessage, /Allow Camera Writes/);
    assert.match(cameraWriteGateMessage, /settings stored on the camera/);
    assert.match(cameraWriteNotReadyMessage, /until detection verifies/);
    assert.match(cameraWriteNotReadyMessage, /Retry Detection/);
});

test('Tour Control accepts only a positive integer tour id', () => {
    assert.equal(parseTourControlId(5), 5);
    assert.equal(parseTourControlId('5'), 5);
    assert.equal(parseTourControlId(' 7 '), 7);
    assert.equal(parseTourControlId('5 = Patrol'), undefined);
    assert.equal(parseTourControlId(''), undefined);
    assert.equal(parseTourControlId('   '), undefined);
    assert.equal(parseTourControlId('0'), undefined);
    assert.equal(parseTourControlId(0), undefined);
    assert.equal(parseTourControlId('-1'), undefined);
    assert.equal(parseTourControlId('1.5'), undefined);
    assert.equal(parseTourControlId('1e2'), undefined);
    assert.equal(parseTourControlId('abc'), undefined);
    assert.equal(parseTourControlId(undefined), undefined);
    assert.equal(parseTourControlId(null), undefined);
});

test('host and port parsing handles IPv4, IPv6 and host-only values', () => {
    assert.deepEqual(splitHostPort('192.168.1.50'), { host: '192.168.1.50' });
    assert.deepEqual(splitHostPort('192.168.1.50:8443'), { host: '192.168.1.50', port: 8443 });
    assert.deepEqual(splitHostPort('[fe80::1]'), { host: 'fe80::1' });
    assert.deepEqual(splitHostPort('[fe80::1]:8443'), { host: 'fe80::1', port: 8443 });
    assert.deepEqual(splitHostPort('fe80::1'), { host: 'fe80::1' });
    assert.deepEqual(splitHostPort('https://192.168.1.50'), { host: '192.168.1.50', port: undefined });
    assert.deepEqual(splitHostPort('https://192.168.1.50:8443/path'), { host: '192.168.1.50', port: 8443 });
    assert.deepEqual(splitHostPort('http://[fe80::1]:8080'), { host: 'fe80::1', port: 8080 });
    assert.deepEqual(parseRtspUrl('rtsp://admin:secret@192.168.1.50:554/stream1'), {
        host: '192.168.1.50',
        username: 'admin',
        password: 'secret',
    });
    assert.deepEqual(parseRtspUrl('rtsp://[fe80::1]/stream1'), { host: 'fe80::1', username: undefined, password: undefined });
    assert.deepEqual(parseRtspUrl('not a url'), {});
});

test('RTSP userinfo decoding failures do not discard the host or the other field', () => {
    assert.deepEqual(parseRtspUrl('rtsp://ad%zzmin:p%2Bass@192.168.1.50:554/stream1'), {
        host: '192.168.1.50',
        username: 'ad%zzmin',
        password: 'p+ass',
    });
    assert.deepEqual(parseRtspUrl('rtsp://admin:bad%zz@192.168.1.50/stream1'), {
        host: '192.168.1.50',
        username: 'admin',
        password: 'bad%zz',
    });
});

test('detected camera connections preserve host ports and tolerate malformed urls', () => {
    assert.deepEqual(detectCameraConnection([
        { key: 'ip', value: '192.168.1.50:8443' },
        { key: 'username', value: 'admin' },
        { key: 'password', value: 'secret' },
    ]), {
        host: '192.168.1.50',
        port: 8443,
        username: 'admin',
        password: 'secret',
    });

    // A malformed urls value must not discard a valid ip field.
    assert.deepEqual(detectCameraConnection([
        { key: 'ip', value: '192.168.1.51' },
        { key: 'urls', value: { not: 'an array' } },
        { key: 'password', value: 'secret' },
    ]), {
        host: '192.168.1.51',
        port: undefined,
        username: undefined,
        password: 'secret',
    });

    // An RTSP URL supplies the host and credentials, but not the HTTPS port.
    const fromRtsp = detectCameraConnection([
        { key: 'url', value: 'rtsp://admin:sec%2Bret@192.168.1.52:554/stream1' },
    ]);
    assert.equal(fromRtsp.host, '192.168.1.52');
    assert.equal(fromRtsp.port, undefined);
    assert.equal(fromRtsp.password, 'sec+ret');
});

test('URL credentials never cross hosts, including when an explicit host is selected', () => {
    const settings = [
        { key: 'url', value: 'http://proxy.example/snapshot' },
        { key: 'rtspUrl', value: 'rtsp://admin:camera-secret@camera.example/stream1' },
    ];
    assert.deepEqual(detectCameraConnection(settings), {
        host: 'camera.example', port: undefined, username: 'admin', password: 'camera-secret',
    });
    assert.deepEqual(detectCameraConnection([
        { key: 'url', value: 'http://proxy.example/snapshot' },
    ]), {
        host: 'proxy.example', port: undefined, username: undefined, password: undefined,
    });
    assert.deepEqual(detectCameraConnection([{ key: 'host', value: 'CAMERA.example.:8443' }, ...settings]), {
        host: 'CAMERA.example.', port: 8443, username: 'admin', password: 'camera-secret',
    });
    assert.deepEqual(detectCameraConnection([
        { key: 'url', value: 'rtsp://admin@camera-a/stream1' },
        { key: 'rtspUrl', value: 'rtsp://admin:wrong-secret@camera-b/stream1' },
    ]), {
        host: 'camera-a', port: undefined, username: 'admin', password: undefined,
    });
});

test('parent credentials follow the RTSP camera endpoint, not a snapshot/proxy URL', () => {
    for (const stream of [
        'rtsp://admin:camera-secret@camera.example/stream1',
        'rtsp://camera.example/stream1',
        'rtsps://camera.example/stream1',
    ]) {
        const settings = [
            { key: 'url', value: 'https://proxy.example/snapshot' },
            { key: 'rtspUrl', value: stream },
            { key: 'username', value: 'admin' },
            { key: 'password', value: 'camera-secret' },
        ];
        const detected = detectCameraConnection(settings);
        assert.deepEqual(detected, {
            host: 'camera.example', port: undefined, username: 'admin', password: 'camera-secret',
        });
        assert.equal(resolveConnectionSettings({}, detected).host, 'camera.example');
        assert.deepEqual(detectCameraConnection([
            { key: 'ip', value: 'camera.example' }, ...settings,
        ]), detected, 'an explicit parent camera address is authoritative too');
    }
});

test('ambiguous URL endpoints cannot inherit unscoped parent credentials', () => {
    for (const urls of [
        ['rtsp://camera-a/stream1', 'rtsp://camera-b/stream2'],
        ['https://proxy-a/snapshot', 'https://proxy-b/snapshot'],
    ]) {
        const detected = detectCameraConnection([
            { key: 'urls', value: urls },
            { key: 'username', value: 'admin' },
            { key: 'password', value: 'camera-secret' },
        ]);
        assert.equal(detected.username, undefined);
        assert.equal(detected.password, undefined);
        assert.throws(() => resolveConnectionSettings({}, detected), /password/);
    }
});

test('an explicit password completes the primary URL before another account is considered', () => {
    assert.deepEqual(detectCameraConnection([
        { key: 'password', value: 'admin-secret' },
        { key: 'url', value: 'rtsp://admin@camera.example/stream1' },
        { key: 'rtspUrl', value: 'rtsp://viewer:viewer-secret@camera.example/stream2' },
    ]), {
        host: 'camera.example', port: undefined, username: 'admin', password: 'admin-secret',
    });
});

test('an explicit username completes the primary URL before another account is considered', () => {
    assert.deepEqual(detectCameraConnection([
        { key: 'username', value: 'admin' },
        { key: 'url', value: 'rtsp://:admin-secret@camera.example/stream1' },
        { key: 'rtspUrl', value: 'rtsp://viewer:viewer-secret@camera.example/stream2' },
    ]), {
        host: 'camera.example', port: undefined, username: 'admin', password: 'admin-secret',
    });
});

test('an explicit username never borrows a password from a different URL account', () => {
    const settings = [
        { key: 'username', value: 'admin' },
        { key: 'password', value: '********' },
        { key: 'url', value: 'rtsp://viewer:viewer-secret@camera.example/stream1' },
    ];
    assert.deepEqual(detectCameraConnection([
        ...settings,
        { key: 'rtspUrl', value: 'rtsp://admin:admin-secret@camera.example/stream2' },
    ]), {
        host: 'camera.example', port: undefined, username: 'admin', password: 'admin-secret',
    });
    assert.deepEqual(detectCameraConnection(settings), {
        host: 'camera.example', port: undefined, username: 'admin', password: undefined,
    });
});

test('URL-only credentials keep partial pairs separate and prefer the first complete pair', () => {
    const settings = [
        { key: 'url', value: 'rtsp://admin@camera.example/stream1' },
        { key: 'rtspUrl', value: 'rtsp://:other-secret@camera.example/stream2' },
    ];
    assert.deepEqual(detectCameraConnection(settings), {
        host: 'camera.example', port: undefined, username: 'admin', password: undefined,
    });
    assert.deepEqual(detectCameraConnection([
        ...settings,
        { key: 'urls', value: [
            'rtsp://viewer:viewer-secret@camera.example/stream3',
            'rtsp://other:other-secret@camera.example/stream4',
        ] },
    ]), {
        host: 'camera.example', port: undefined, username: 'viewer', password: 'viewer-secret',
    });
});

test('a complete explicit credential pair takes precedence over URL accounts', () => {
    assert.deepEqual(detectCameraConnection([
        { key: 'username', value: 'admin' },
        { key: 'password', value: 'admin-secret' },
        { key: 'url', value: 'rtsp://viewer:viewer-secret@camera.example/stream1' },
    ]), {
        host: 'camera.example', port: undefined, username: 'admin', password: 'admin-secret',
    });
});

test('equivalent IPv6 literals share URL credentials without changing the selected host or port', () => {
    for (const [explicit, urlHost, expectedHost, expectedPort] of [
        ['2001:db8:0:0:0:0:0:1', '2001:db8::1', '2001:db8:0:0:0:0:0:1', undefined],
        ['2001:db8::1', '2001:db8:0:0:0:0:0:1', '2001:db8::1', undefined],
        ['[2001:0DB8:0000:0000:0000:0000:0000:0001]:8443', '2001:db8::1', '2001:0DB8:0000:0000:0000:0000:0000:0001', 8443],
        ['::ffff:192.0.2.1', '::ffff:c000:201', '::ffff:192.0.2.1', undefined],
    ] as const) {
        assert.deepEqual(detectCameraConnection([
            { key: 'host', value: explicit },
            { key: 'rtspUrl', value: `rtsp://admin:admin-secret@[${urlHost}]:554/stream1` },
        ]), {
            host: expectedHost, port: expectedPort, username: 'admin', password: 'admin-secret',
        }, explicit);
    }
    assert.deepEqual(detectCameraConnection([
        { key: 'host', value: '2001:db8:0:0:0:0:0:2' },
        { key: 'rtspUrl', value: 'rtsp://admin:other-secret@[2001:db8::1]/stream1' },
    ]), {
        host: '2001:db8:0:0:0:0:0:2', port: undefined, username: undefined, password: undefined,
    });
});

test('connection resolution prefers an explicit host port and keeps detected ports', () => {
    assert.deepEqual(resolveConnectionSettings({
        host: '',
        username: '',
        password: '',
        port: 443,
        channel: 0,
    }, {
        host: '192.168.1.50',
        port: 8443,
        username: 'admin',
        password: 'secret',
    }), {
        host: '192.168.1.50',
        port: 8443,
        username: 'admin',
        password: 'secret',
        channel: 0,
    });

    assert.deepEqual(resolveConnectionSettings({
        host: '192.168.1.60:9443',
        username: 'operator',
        password: 'override',
        port: 443,
        channel: 2,
    }, {
        host: '192.168.1.50',
        port: 8443,
        username: 'admin',
        password: 'secret',
    }), {
        host: '192.168.1.60',
        port: 9443,
        username: 'operator',
        password: 'override',
        channel: 2,
    });

    // An explicit host without a port must not inherit the detected camera's
    // non-standard port; use the configured HTTPS port.
    const overridden = resolveConnectionSettings({
        host: '192.168.1.60',
        port: 443,
    }, {
        host: '192.168.1.50',
        port: 8443,
        password: 'secret',
    });
    assert.equal(overridden.port, 443);

    assert.throws(() => resolveConnectionSettings({}, {}), (error: unknown) => {
        return error instanceof VigiError && error.kind === 'config';
    });
});

test('PTZ status formatting is readable', () => {
    assert.equal(formatStatus({}), 'No status returned');
    assert.equal(
        formatStatus({
            positionPan: '0.7',
            positionTilt: '0.6',
            statusPan: 'idle',
            statusTilt: 'moving',
        }),
        'pan 0.7 (idle), tilt 0.6 (moving)',
    );
});


test('detected park configuration drives the park settings', () => {
    assert.deepEqual(parkSettingsFromConfig({
        enabled: false,
        parkTime: 600,
        actionMode: 'tour',
        actionId: 1,
        type: 'id',
    }), {
        parkEnabled: false,
        parkTime: 600,
        parkMode: 'tour',
        parkActionId: 1,
    });
});

test('host parsing tolerates malformed URLs and bare ports', () => {
    assert.deepEqual(splitHostPort(''), { host: '' });
    assert.deepEqual(splitHostPort('   '), { host: '' });
    assert.deepEqual(splitHostPort(':443'), { host: ':443' });
    assert.deepEqual(splitHostPort('https://[fe80::1'), { host: 'https://[fe80::1' });
    assert.deepEqual(splitHostPort('[fe80::1]:bad'), { host: 'fe80::1' });
    assert.deepEqual(splitHostPort('[fe80::1]extra'), { host: 'fe80::1' });
    assert.deepEqual(splitHostPort('camera.local:8443'), { host: 'camera.local', port: 8443 });
    assert.deepEqual(splitHostPort('2001:db8::1'), { host: '2001:db8::1' });
});

test('camera connection detection handles urls arrays, aliases and masked passwords', () => {
    assert.deepEqual(detectCameraConnection([
        { key: 'urls', value: ['', 'rtsp://operator:sec%2Bret@192.168.1.53:554/stream1'] },
    ]), {
        host: '192.168.1.53',
        port: undefined,
        username: 'operator',
        password: 'sec+ret',
    });

    assert.deepEqual(detectCameraConnection([
        { key: 'address', value: 'https://192.168.1.54:9443/path' },
        { key: 'username', value: 'admin' },
        { key: 'password', value: '********' },
    ]), {
        host: '192.168.1.54',
        port: 9443,
        username: 'admin',
        password: undefined,
    });

    assert.deepEqual(detectCameraConnection([
        { key: 'ip', value: '' },
        { key: 'username', value: '  ' },
    ]), {
        host: undefined,
        port: undefined,
        username: undefined,
        password: undefined,
    });
});

test('connection resolution validates passwords, ports and channels', () => {
    // A masked plugin password falls back to the detected camera password.
    const masked = resolveConnectionSettings({
        host: '192.168.1.50',
        password: '********',
        port: 443,
        channel: 0,
    }, {
        password: 'detected',
    });
    assert.equal(masked.password, 'detected');

    assert.throws(
        () => resolveConnectionSettings({ host: '192.168.1.50' }, {}),
        (error: unknown) => error instanceof VigiError && /password/.test(error.message),
    );
    assert.throws(
        () => resolveConnectionSettings({ host: '192.168.1.50', password: 'x', port: 70000 }, {}),
        (error: unknown) => error instanceof VigiError && /port/.test(error.message),
    );
    assert.throws(
        () => resolveConnectionSettings({ host: '192.168.1.50', password: 'x', channel: 257 }, {}),
        (error: unknown) => error instanceof VigiError && /channel/.test(error.message),
    );

    // A non-integer channel is treated as standalone channel 0.
    assert.equal(resolveConnectionSettings({
        host: '192.168.1.50',
        password: 'x',
        channel: 1.5,
    }, {}).channel, 0);
});

test('status formatting covers partial axes and park preset mode', () => {
    assert.equal(formatStatus({ positionPan: '0.1', statusPan: 'moving' }), 'pan 0.1 (moving)');
    assert.equal(formatStatus({ statusTilt: 'idle' }), 'tilt idle');
    assert.equal(formatStatus({ positionZoom: '2.5', statusZoom: 'idle' }), 'zoom 2.5 (idle)');

    assert.deepEqual(parkSettingsFromConfig({
        enabled: true,
        parkTime: 30,
        actionMode: 'preset',
        actionId: 2,
        type: 'id',
    }), {
        parkEnabled: true,
        parkTime: 30,
        parkMode: 'preset',
        parkActionId: 2,
    });
});

test('park settings preserve an uncoerced mode for display', () => {
    assert.deepEqual(parkSettingsFromConfig({
        enabled: true,
        parkTime: 100,
        actionMode: 'scan',
        actionId: 3,
        type: 'index',
    }), {
        parkEnabled: true,
        parkTime: 100,
        parkMode: 'scan',
        parkActionId: 3,
    });
});
