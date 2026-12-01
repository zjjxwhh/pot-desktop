import { Card, Button, Dropdown, Label } from '@heroui/react';
import { useTranslation } from 'react-i18next';
import { IconTransfer } from '@tabler/icons-react';
import React, { useEffect } from 'react';
import { atom, useAtom, useAtomValue } from 'jotai';

import { languageList, LanguageFlag, resolveTargetLanguage } from '../../../../utils/language';
import { detectLanguageAtom, submissionAtom } from '../SourceArea';
import { useConfig } from '../../../../hooks';

export const sourceLanguageAtom = atom();
export const targetLanguageAtom = atom();

export default function LanguageArea() {
    const [rememberLanguage] = useConfig('translate_remember_language', false);
    const [translateSourceLanguage, setTranslateSourceLanguage] = useConfig('translate_source_language', 'auto');
    const [translateTargetLanguage, setTranslateTargetLanguage] = useConfig('translate_target_language', 'zh_cn');
    const [translateSecondLanguage] = useConfig('translate_second_language', 'en');

    const [sourceLanguage, setSourceLanguage] = useAtom(sourceLanguageAtom);
    const [targetLanguage, setTargetLanguage] = useAtom(targetLanguageAtom);
    const detectLanguage = useAtomValue(detectLanguageAtom);
    const submission = useAtomValue(submissionAtom);
    const { t } = useTranslation();

    const displayTargetLanguage = resolveTargetLanguage(
        sourceLanguage,
        targetLanguage,
        detectLanguage,
        submission?.secondLanguage ?? translateSecondLanguage
    );

    useEffect(() => {
        if (translateSourceLanguage) {
            setSourceLanguage(translateSourceLanguage);
        }
        if (translateTargetLanguage) {
            setTargetLanguage(translateTargetLanguage);
        }
    }, [translateSourceLanguage, translateTargetLanguage]);

    useEffect(() => {
        if (rememberLanguage !== null && rememberLanguage) {
            setTranslateSourceLanguage(sourceLanguage);
            setTranslateTargetLanguage(targetLanguage);
        }
    }, [sourceLanguage, targetLanguage, rememberLanguage]);

    return (
        <Card className='bg-surface-secondary gap-0 overflow-hidden p-0'>
            <Card.Footer className='bg-surface-secondary grid grid-cols-[1fr_auto_1fr] p-0 h-8'>
                <div className='flex h-full self-stretch'>
                    <Dropdown>
                        <Button
                            variant='ghost'
                            className='h-full hover:bg-foreground/10 hover:text-foreground'
                        >
                            <span className={`fi fi-${LanguageFlag[sourceLanguage]}`} />
                            {t(`languages.${sourceLanguage}`)}
                        </Button>
                        <Dropdown.Popover>
                            <Dropdown.Menu
                                className='max-h-[50vh] overflow-y-auto'
                                onAction={(key) => {
                                    setSourceLanguage(key);
                                }}
                            >
                                <Dropdown.Item id='auto' textValue={t('languages.auto')}>
                                    <span className={`fi fi-${LanguageFlag.auto}`} />
                                    <Label>{t('languages.auto')}</Label>
                                </Dropdown.Item>
                                {languageList.map((x) => {
                                    return (
                                        <Dropdown.Item id={x} textValue={t(`languages.${x}`)} key={x}>
                                            <span className={`fi fi-${LanguageFlag[x]}`} />
                                            <Label>{t(`languages.${x}`)}</Label>
                                        </Dropdown.Item>
                                    );
                                })}
                            </Dropdown.Menu>
                        </Dropdown.Popover>
                    </Dropdown>
                </div>
                <div className='flex h-full self-stretch justify-center'>
                    <Button
                        isIconOnly
                        variant='ghost'
                        className='h-full hover:bg-foreground/10 hover:text-foreground'
                        onPress={async () => {
                            if (sourceLanguage !== 'auto') {
                                const oldSourceLanguage = sourceLanguage;
                                setSourceLanguage(targetLanguage);
                                setTargetLanguage(oldSourceLanguage);
                            } else {
                                if (detectLanguage !== '') {
                                    if (targetLanguage === translateTargetLanguage) {
                                        setTargetLanguage(detectLanguage);
                                    } else {
                                        setTargetLanguage(translateTargetLanguage);
                                    }
                                } else {
                                    if (targetLanguage === translateSecondLanguage) {
                                        setTargetLanguage(translateTargetLanguage);
                                    } else {
                                        setTargetLanguage(translateSecondLanguage);
                                    }
                                }
                            }
                        }}
                    >
                        <IconTransfer />
                    </Button>
                </div>
                <div className='flex h-full self-stretch justify-end'>
                    <Dropdown>
                        <Button
                            variant='ghost'
                            className='h-full hover:bg-foreground/10 hover:text-foreground'
                        >
                            <span className={`fi fi-${LanguageFlag[displayTargetLanguage]}`} />
                            {t(`languages.${displayTargetLanguage}`)}
                        </Button>
                        <Dropdown.Popover>
                            <Dropdown.Menu
                                className='max-h-[50vh] overflow-y-auto'
                                onAction={(key) => {
                                    setTargetLanguage(key);
                                }}
                            >
                                {languageList.map((x) => {
                                    return (
                                        <Dropdown.Item id={x} textValue={t(`languages.${x}`)} key={x}>
                                            <span className={`fi fi-${LanguageFlag[x]}`} />
                                            <Label>{t(`languages.${x}`)}</Label>
                                        </Dropdown.Item>
                                    );
                                })}
                            </Dropdown.Menu>
                        </Dropdown.Popover>
                    </Dropdown>
                </div>
            </Card.Footer>
        </Card>
    );
}
