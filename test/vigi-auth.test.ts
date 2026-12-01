import assert from 'node:assert/strict';
import crypto from 'crypto';
import test from 'node:test';
import { VigiError } from '../src/vigi-error';
import { buildLoginRequest, md5UpperPassword, rsaEncrypt, selectEncryptType } from '../src/vigi-auth';

function keyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'der' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    return {
        publicKeyBase64: publicKey.toString('base64'),
        privateKey,
    };
}

test('md5UpperPassword matches the verified VIGI salted MD5', () => {
    assert.equal(md5UpperPassword('test'), 'F8789A847F31D3F6A8B04010C0F2C4EE');
});

test('rsaEncrypt accepts the camera bare base64 SPKI key', () => {
    const { publicKeyBase64, privateKey } = keyPair();
    const encrypted = rsaEncrypt('hello:nonce', publicKeyBase64);
    const decrypted = crypto.privateDecrypt(
        { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(encrypted, 'base64'),
    ).toString();
    assert.equal(decrypted, 'hello:nonce');
});

test('buildLoginRequest uses RSA encrypt_type 2 and key_2', () => {
    const { publicKeyBase64, privateKey } = keyPair();
    const request = buildLoginRequest({
        encrypt_type: ['1', '2'],
        key_2: publicKeyBase64,
        nonce: 'N123',
        passwdType: 'md5',
    }, 'admin', 'secret');

    assert.equal(request.body.login.encrypt_type, '2');
    assert.equal(request.body.login.passwdType, 'md5');
    assert.equal(request.body.login.keyType, '1');
    assert.equal(request.body.login.username, 'admin');

    const decrypted = crypto.privateDecrypt(
        { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(decodeURIComponent(request.body.login.password), 'base64'),
    ).toString();
    assert.equal(decrypted, `${md5UpperPassword('secret')}:N123`);
});

test('selectEncryptType prefers the verified RSA type', () => {
    assert.equal(selectEncryptType({ encrypt_type: ['1', '2'] }), '2');
    assert.equal(selectEncryptType({ encrypt_type: ['2', '3'] }), '2');
    assert.equal(selectEncryptType({ encrypt_type: '2' }), '2');
    assert.equal(selectEncryptType({}), undefined);
});

test('unsupported encryption is a config error, not a transport error', () => {
    assert.throws(
        () => buildLoginRequest({ encrypt_type: '1', nonce: 'x', key: 'x' }, 'admin', 'secret'),
        (error: unknown) => error instanceof VigiError && error.kind === 'config',
    );
});

test('an unparsable camera key is a config error', () => {
    assert.throws(
        () => buildLoginRequest({
            encrypt_type: '2',
            key_2: 'not a key',
            nonce: 'x',
            passwdType: 'md5',
        }, 'admin', 'secret'),
        (error: unknown) => error instanceof VigiError && error.kind === 'config',
    );
});

test('rsaEncrypt accepts PEM and URL-encoded camera keys', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const pemEncrypted = rsaEncrypt('pem:nonce', publicKey);
    assert.equal(crypto.privateDecrypt(
        { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(pemEncrypted, 'base64'),
    ).toString(), 'pem:nonce');

    const der = crypto.createPublicKey(publicKey).export({ type: 'spki', format: 'der' }).toString('base64');
    const urlEncoded = rsaEncrypt('url:nonce', encodeURIComponent(der));
    assert.equal(crypto.privateDecrypt(
        { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(urlEncoded, 'base64'),
    ).toString(), 'url:nonce');
});

test('buildLoginRequest falls back to key and omits keyType', () => {
    const { publicKeyBase64, privateKey } = keyPair();
    const request = buildLoginRequest({
        encrypt_type: '2',
        key: publicKeyBase64,
        nonce: 'N',
        passwdType: 'md5',
    }, 'ad min', 'p+w');

    assert.equal(request.body.login.keyType, undefined);
    assert.equal(request.body.login.username, 'ad%20min');
    assert.equal(decodeURIComponent(request.body.login.username), 'ad min');
    const decrypted = crypto.privateDecrypt(
        { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(decodeURIComponent(request.body.login.password), 'base64'),
    ).toString();
    assert.equal(decrypted, `${md5UpperPassword('p+w')}:N`);
});

test('unsupported password types and missing keys are config errors', () => {
    assert.throws(
        () => buildLoginRequest({ encrypt_type: '2', passwdType: 'sha256', key: 'x' }, 'admin', 'secret'),
        (error: unknown) => error instanceof VigiError && error.kind === 'config' && /password type/.test(error.message),
    );
    assert.throws(
        () => buildLoginRequest({ encrypt_type: '2', passwdType: 'md5' }, 'admin', 'secret'),
        (error: unknown) => error instanceof VigiError && error.kind === 'config' && /public key/.test(error.message),
    );
});

test('selectEncryptType ignores non-numeric advertised types', () => {
    assert.equal(selectEncryptType({ encrypt_type: ['bad', '1', '2', '3x'] }), '2');
    assert.equal(selectEncryptType({ encrypt_type: ['bad'] }), undefined);
    assert.equal(selectEncryptType({ encrypt_type: '3' }), '3');
});
