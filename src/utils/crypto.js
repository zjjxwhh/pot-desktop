import { hmac } from '@noble/hashes/hmac.js';
import { md5, sha1 } from '@noble/hashes/legacy.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export { bytesToHex, hexToBytes, hmac, md5, sha1, sha256, sha512, utf8ToBytes };

export function md5Hex(message) {
    const bytes = typeof message === 'string' ? utf8ToBytes(message) : message;
    return bytesToHex(md5(bytes));
}

export function sha256Hex(message) {
    return bytesToHex(sha256(utf8ToBytes(message)));
}

export function hmacSha256(message, key) {
    const keyBytes = typeof key === 'string' ? utf8ToBytes(key) : key;
    return hmac(sha256, keyBytes, utf8ToBytes(message));
}

export function bytesToBase64(bytes) {
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary);
}

export function base64ToUtf8(base64) {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}
