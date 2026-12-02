import i18n from '../../../i18n';
import { fetch } from '@tauri-apps/plugin-http';
import { bytesToBase64, hmac, sha1, utf8ToBytes } from '../../../utils/crypto.js';

export async function translate(text, from, to, options = {}) {
    const { config } = options;

    const { accesskey_id, accesskey_secret } = config;

    function getRandomNumber() {
        const rand = Math.floor(Math.random() * 99999) + 100000;
        return rand * 1000;
    }
    if (accesskey_id === '' || accesskey_secret === '') {
        throw i18n.t('services.translate.alibaba.accesskey_secret_required');
    }

    let today = new Date();
    let timestamp = today.toISOString().replaceAll(/\.[0-9]*/g, '');
    let endpoint = 'http://mt.cn-hangzhou.aliyuncs.com/';
    let url_path = 'api/translate/web/general';

    let query = `AccessKeyId=${accesskey_id}&Action=TranslateGeneral&Format=JSON&FormatType=text&Scene=general&SignatureMethod=HMAC-SHA1&SignatureNonce=${getRandomNumber()}&SignatureVersion=1.0&SourceLanguage=${from}&SourceText=${encodeURIComponent(
        text
    )}&TargetLanguage=${to}&Timestamp=${encodeURIComponent(timestamp)}&Version=2018-10-12`;

    let CanonicalizedQueryString = endpoint + url_path + '?' + query;

    let stringToSign = 'GET' + '&' + encodeURIComponent('/') + '&' + encodeURIComponent(query);

    stringToSign = stringToSign.replaceAll('!', '%2521');
    stringToSign = stringToSign.replaceAll("'", '%2527');
    stringToSign = stringToSign.replaceAll('(', '%2528');
    stringToSign = stringToSign.replaceAll(')', '%2529');
    stringToSign = stringToSign.replaceAll('*', '%252A');
    stringToSign = stringToSign.replaceAll('+', '%252B');
    stringToSign = stringToSign.replaceAll(',', '%252C');

    let signature = bytesToBase64(hmac(sha1, utf8ToBytes(accesskey_secret + '&'), utf8ToBytes(stringToSign)));

    CanonicalizedQueryString = CanonicalizedQueryString + '&Signature=' + encodeURIComponent(signature);

    let res = await fetch(CanonicalizedQueryString, {
        method: 'GET',
    });

    if (res.ok) {
        let result = await res.json();
        if (result['Code'] === '200') {
            return result['Data']['Translated'].trim();
        } else {
            throw i18n.t('config.service.service_request_error', { detail: JSON.stringify(result) });
        }
    } else {
        throw i18n.t('config.service.http_request_error', { status: res.status, detail: JSON.stringify(await res.json()) });
    }
}

export * from './Config';
export * from './info';
