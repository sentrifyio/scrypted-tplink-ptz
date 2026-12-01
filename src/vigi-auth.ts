import crypto from 'crypto';
import { VigiError } from './vigi-error';

export const VIGI_PASSWORD_SALT = 'TPCQ75NF2Y:';

export interface VigiEncryptInfo {
    encrypt_type?: string | string[];
    key?: string;
    key_2?: string;
    nonce?: string;
    passwdType?: string;
}

export interface VigiLoginRequest {
    body: {
        method: 'do';
        login: {
            encrypt_type: string;
            passwdType: string;
            password: string;
            username: string;
            keyType?: string;
        };
    };
}

export function md5UpperPassword(password: string): string {
    return crypto.createHash('md5')
        .update(VIGI_PASSWORD_SALT + password)
        .digest('hex')
        .toUpperCase();
}

export function rsaEncrypt(text: string, cameraKey: string): string {
    let keyText = cameraKey.trim();
    try {
        keyText = decodeURIComponent(keyText);
    }
    catch {
        // The key is not URL-encoded; keep it as-is.
    }

    let key: crypto.KeyObject;
    if (keyText.includes('BEGIN PUBLIC KEY')) {
        key = crypto.createPublicKey(keyText);
    }
    else {
        // The camera returns a bare base64 SubjectPublicKeyInfo (DER), not PEM.
        const der = Buffer.from(keyText.replace(/\s+/g, ''), 'base64');
        key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    }

    return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(text)).toString('base64');
}

export function selectEncryptType(info: VigiEncryptInfo): string | undefined {
    const values = Array.isArray(info.encrypt_type)
        ? info.encrypt_type
        : info.encrypt_type === undefined ? [] : [info.encrypt_type];
    const valid = values
        .map(value => String(value).trim())
        .filter(value => value !== '' && Number.isFinite(Number(value)));
    if (!valid.length)
        return undefined;
    // The verified VIGI login flow uses RSA (encrypt_type 2). Firmware that
    // advertises a newer method as well must still negotiate 2, not the
    // highest value.
    if (valid.some(value => Number(value) === 2))
        return '2';
    return valid.sort((a, b) => Number(b) - Number(a))[0];
}

export function buildLoginRequest(info: VigiEncryptInfo, username: string, password: string): VigiLoginRequest {
    const encryptType = selectEncryptType(info);
    if (encryptType !== '2')
        throw new VigiError('The camera does not advertise the verified RSA login method (encrypt_type 2).', 'config');

    const passwdType = info.passwdType || 'md5';
    if (passwdType !== 'md5')
        throw new VigiError(`Unsupported VIGI password type "${passwdType}". This plugin supports the verified md5/RSA flow.`, 'config');

    const cameraKey = info.key_2 || info.key;
    if (!cameraKey)
        throw new VigiError('The camera did not return a public key for login.', 'config');

    let rsaPassword: string;
    try {
        const md5 = md5UpperPassword(password);
        rsaPassword = rsaEncrypt(`${md5}:${info.nonce || ''}`, cameraKey);
    }
    catch (error) {
        throw new VigiError('The camera public key could not be parsed.', 'config');
    }

    return {
        body: {
            method: 'do',
            login: {
                encrypt_type: encryptType,
                passwdType,
                password: encodeURIComponent(rsaPassword),
                username: encodeURIComponent(username),
                ...(info.key_2 ? { keyType: '1' } : {}),
            },
        },
    };
}
