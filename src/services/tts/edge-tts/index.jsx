import i18n from '../../../i18n';
import { invoke } from '@tauri-apps/api/core';

import { getDefaultVoice } from './voices';
import { Language } from './info';

const MAX_CHUNK_BYTES = 3000;

function resolveVoice(lang, config) {
    const custom = (config?.voiceConfig ?? []).find((item) => item?.voice && Language[item?.language] === lang);
    return custom?.voice ?? getDefaultVoice(lang);
}

// 按字节预算切分长文本：先在标点/空白处断开，单段仍超限时再按字符硬切
function splitText(text, maxBytes) {
    const encoder = new TextEncoder();
    if (encoder.encode(text).length <= maxBytes) {
        return [text];
    }

    const pieces = text.match(/[^\s。．！？!?;；]*[\s。．！？!?;；]*/g)?.filter(Boolean) ?? [text];
    const chunks = [];
    let current = '';
    let currentBytes = 0;

    const flush = () => {
        if (current !== '') {
            chunks.push(current);
            current = '';
            currentBytes = 0;
        }
    };

    for (const piece of pieces) {
        const pieceBytes = encoder.encode(piece).length;
        if (pieceBytes > maxBytes) {
            flush();
            for (const char of piece) {
                const charBytes = encoder.encode(char).length;
                if (currentBytes + charBytes > maxBytes) {
                    flush();
                }
                current += char;
                currentBytes += charBytes;
            }
            continue;
        }
        if (currentBytes + pieceBytes > maxBytes) {
            flush();
        }
        current += piece;
        currentBytes += pieceBytes;
    }
    flush();

    return chunks;
}

export async function tts(text, lang, options = {}) {
    const { config } = options;

    const voice = resolveVoice(lang, config);
    if (!voice) {
        throw i18n.t('services.tts.edge_tts.unsupported_language', { lang });
    }
    // 去掉 XML 不接受的控制字符，避免服务端直接断开连接
    const content = text.replace(/\p{Cc}/gu, ' ').trim();
    if (content === '') {
        throw i18n.t('services.tts.edge_tts.text_empty');
    }

    try {
        const audio = await invoke('edge_tts', { voice, chunks: splitText(content, MAX_CHUNK_BYTES) });
        return new Uint8Array(audio);
    } catch (error) {
        if (error === 'request_timeout' || error === 'no_audio_data') {
            throw i18n.t(`services.tts.edge_tts.${error}`);
        }
        throw error;
    }
}

export * from './Config';
export * from './voices';
export * from './info';
