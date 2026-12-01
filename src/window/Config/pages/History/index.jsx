import {
    Modal,
    useOverlayState,
    Table,
    Tabs,
    Surface,
    TextArea,
    TextField,
    Button,
    ButtonGroup,
    Pagination,
    EmptyState,
    toast,
} from '@heroui/react';
import { IconInbox, IconLanguage } from '@tabler/icons-react';
import { readDir, BaseDirectory, readTextFile, exists } from '@tauri-apps/plugin-fs';
import { appConfigDir, join } from '@tauri-apps/api/path';
import { convertFileSrc } from '@tauri-apps/api/core';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Database from '@tauri-apps/plugin-sql';

import * as builtinCollectionServices from '../../../../services/collection';
import { invoke_plugin } from '../../../../utils/invoke_plugin';
import * as builtinServices from '../../../../services/translate';
import { useConfig } from '../../../../hooks';
import { LanguageFlag } from '../../../../utils/language';
import { resolveServiceIcon } from '../../../../utils/service_icon';
import { store } from '../../../../utils/store';
import {
    ServiceSourceType,
    INSTANCE_NAME_CONFIG_KEY,
    getServiceName,
    getServiceSouceType,
} from '../../../../utils/service_instance';

const historyDb = Database.get('sqlite:history.db');

export default function History() {
    const [collectionServiceList] = useConfig('collection_service_list', []);
    const state = useOverlayState();
    const [pluginList, setPluginList] = useState(null);
    const [selectedItem, setSelectItem] = useState(null);
    const [service, setService] = useState('');
    const [edits, setEdits] = useState({});
    const activeResult = edits[service] ?? selectedItem?.results[service] ?? '';
    const [page, setPage] = useState(1);
    const [total, setTotal] = useState(0);
    const [items, setItems] = useState([]);
    const { t } = useTranslation();
    useEffect(() => {
        loadPluginList();
    }, []);

    useEffect(() => {
        let active = true;
        readPage(page).then(({ count, rows }) => {
            if (active) {
                setTotal(count);
                setItems(rows);
            }
        }).catch((error) => toast.danger(String(error)));
        return () => { active = false; };
    }, [page]);

    async function readPage(pageNumber) {
        const [{ count }] = await historyDb.select('SELECT COUNT(*) AS count FROM history');
        const rows = await historyDb.select(
            `SELECT id, text, source, target, timestamp,
                    (SELECT json_group_array(key) FROM json_each(history.results)) AS services
             FROM history ORDER BY timestamp DESC, id DESC LIMIT 20 OFFSET $1`,
            [20 * (pageNumber - 1)]
        );
        const parsed = rows.map((row) => ({ ...row, services: JSON.parse(row.services) }));
        const keys = new Set(parsed.flatMap((row) => row.services.slice(0, 5)));
        const configs = new Map(await Promise.all(Array.from(keys, async (key) => [key, await store.get(key)])));
        return {
            count,
            rows: parsed.map((row) => ({
                ...row,
                visibleServices: row.services.slice(0, 5).map((key) => ({ key, config: configs.get(key) })),
            })),
        };
    }

    function serviceDetails(key, config) {
        const name = getServiceName(key);
        const plugin = pluginList.translate[name];
        return {
            key,
            label: config?.[INSTANCE_NAME_CONFIG_KEY] || plugin?.display || t(`services.translate.${name}.title`, { defaultValue: name }),
            icon: resolveServiceIcon(config, plugin?.icon ?? builtinServices[name]?.info.icon),
        };
    }

    async function openItem(id) {
        const [row] = await historyDb.select('SELECT * FROM history WHERE id=$1', [id]);
        if (!row) return;
        const item = { ...row, results: JSON.parse(row.results) };
        const services = Object.keys(item.results);
        const tabs = await Promise.all(services.map(async (key) => serviceDetails(key, await store.get(key))));
        setService(services[0]);
        setEdits({});
        setSelectItem({ ...item, tabs });
        state.open();
    }

    async function clearData() {
        await historyDb.execute('DELETE FROM history');
        await historyDb.execute('VACUUM');
        setItems([]);
        setTotal(0);
        setPage(1);
    }

    async function updateData() {
        await historyDb.execute(
            'UPDATE history SET text=$1, results=json_patch(results, $2) WHERE id=$3',
            [selectedItem.text.trim(), JSON.stringify(edits), selectedItem.id]
        );
        const { count, rows } = await readPage(page);
        setTotal(count);
        setItems(rows);
    }

    const formatDate = (date) => {
        function padTo2Digits(num) {
            return num.toString().padStart(2, '0');
        }
        const year = date.getFullYear().toString().slice(2, 4);
        const month = padTo2Digits(date.getMonth() + 1);
        const day = padTo2Digits(date.getDate());
        const hour = padTo2Digits(date.getHours());
        const minute = padTo2Digits(date.getMinutes());
        const second = padTo2Digits(date.getSeconds());
        return `${year}/${month}/${day} ${hour}:${minute}:${second}`;
    };
    const loadPluginList = async () => {
        const serviceTypeList = ['translate', 'collection'];
        let temp = {};
        for (const serviceType of serviceTypeList) {
            temp[serviceType] = {};
            if (await exists(`plugins/${serviceType}`, { baseDir: BaseDirectory.AppConfig })) {
                const plugins = await readDir(`plugins/${serviceType}`, { baseDir: BaseDirectory.AppConfig });
                for (const plugin of plugins) {
                    const infoStr = await readTextFile(`plugins/${serviceType}/${plugin.name}/info.json`, {
                        baseDir: BaseDirectory.AppConfig,
                    });
                    let pluginInfo = JSON.parse(infoStr);
                    if ('icon' in pluginInfo) {
                        const appConfigDirPath = await appConfigDir();
                        const iconPath = await join(
                            appConfigDirPath,
                            `/plugins/${serviceType}/${plugin.name}/${pluginInfo.icon}`
                        );
                        pluginInfo.icon = convertFileSrc(iconPath);
                    }
                    temp[serviceType][plugin.name] = pluginInfo;
                }
            }
        }
        setPluginList({ ...temp });
    };

    const getPaginationItems = () => {
        const totalPages = Math.ceil(total / 20);
        const maxItems = 7;

        if (totalPages <= maxItems) {
            return Array.from({ length: totalPages }, (_, i) => i + 1);
        }

        const items = [];

        if (page <= 4) {
            items.push(1, 2, 3, 4, 5, 'ellipsis', totalPages);
        } else if (page >= totalPages - 3) {
            items.push(1, 'ellipsis', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages);
        } else {
            items.push(1, 'ellipsis', page - 1, page, page + 1, 'ellipsis', totalPages);
        }

        return items;
    };

    return (
        pluginList !== null && (
            <div className='h-full flex flex-col'>
                <Table className='flex-1 min-h-0 overflow-y-auto pt-1'>
                    <Table.ScrollContainer className='h-full'>
                        {items.length === 0 ? (
                            <EmptyState className='flex h-full w-full flex-col items-center justify-center gap-4 text-center'>
                                <IconInbox className='size-8 text-muted' />
                                <span className='text-base text-muted'>{t('config.history.no_history')}</span>
                            </EmptyState>
                        ) : (
                            <Table.Content
                                className='w-full table-fixed'
                                selectionMode='single'
                                selectionBehavior='toggle'
                                onRowAction={(id) => openItem(id).catch((error) => toast.danger(String(error)))}
                            >
                                <Table.Header className='hidden'>
                                    <Table.Column id='service'>{t('config.history.service')}</Table.Column>
                                    <Table.Column id='text' isRowHeader>{t('config.history.text')}</Table.Column>
                                    <Table.Column id='source'>{t('config.history.source')}</Table.Column>
                                    <Table.Column id='target'>{t('config.history.target')}</Table.Column>
                                    <Table.Column id='timestamp'>{t('config.history.timestamp')}</Table.Column>
                                </Table.Header>
                                <Table.Body items={items}>
                                {(item) => {
                                    const services = item.services;
                                    return (
                                        <Table.Row id={item.id}>
                                            <Table.Cell className='w-30 px-2'>
                                                <div className='flex items-center gap-1'>
                                                    {item.visibleServices.map(({ key, config }) => {
                                                        const { label, icon } = serviceDetails(key, config);
                                                        return icon ? (
                                                            <img key={key} src={icon} alt={label} title={label} className='size-4 shrink-0' />
                                                        ) : (
                                                            <IconLanguage key={key} aria-label={label} role='img' className='size-4 shrink-0' />
                                                        );
                                                    })}
                                                    {services.length > 5 && <span className='text-xs'>+{services.length - 5}</span>}
                                                </div>
                                            </Table.Cell>
                                            <Table.Cell className='px-1'>
                                                <p className='truncate'>
                                                    {item.text}
                                                </p>
                                            </Table.Cell>
                                            <Table.Cell className='w-7 px-0'>
                                                <span className={`fi fi-${LanguageFlag[item.source]}`} />
                                            </Table.Cell>
                                            <Table.Cell className='w-7 px-0'>
                                                <span className={`fi fi-${LanguageFlag[item.target]}`} />
                                            </Table.Cell>
                                            <Table.Cell className='w-35 px-0'>
                                                <p className='text-center whitespace-nowrap'>
                                                    {formatDate(new Date(item.timestamp))}
                                                </p>
                                            </Table.Cell>
                                        </Table.Row>
                                    );
                                }}
                            </Table.Body>
                        </Table.Content>
                        )}
                    </Table.ScrollContainer>
                </Table>
                <div className='mt-2 flex justify-around'>
                    <Pagination className='my-auto'>
                        <Pagination.Content>
                            <Pagination.Item>
                                <Pagination.Previous
                                    isDisabled={page === 1}
                                    onPress={() => setPage(page - 1)}
                                >
                                    <Pagination.PreviousIcon />
                                </Pagination.Previous>
                            </Pagination.Item>
                            {getPaginationItems().map((item, index) => (
                                <Pagination.Item key={`${item}-${index}`}>
                                    {item === 'ellipsis' ? (
                                        <Pagination.Ellipsis />
                                    ) : (
                                        <Pagination.Link
                                            isActive={item === page}
                                            onPress={() => setPage(item)}
                                        >
                                            {item}
                                        </Pagination.Link>
                                    )}
                                </Pagination.Item>
                            ))}
                            <Pagination.Item>
                                <Pagination.Next
                                    isDisabled={page >= Math.ceil(total / 20)}
                                    onPress={() => setPage(page + 1)}
                                >
                                    <Pagination.NextIcon />
                                </Pagination.Next>
                            </Pagination.Item>
                        </Pagination.Content>
                    </Pagination>
                    <Button
                        size='sm'
                        variant='danger'
                        className='my-auto'
                        onPress={clearData}
                    >
                        {t('common.clear')}
                    </Button>
                </div>

                <Modal
                    state={state}
                >
                    <Modal.Backdrop>
                        <Modal.Container scroll='inside'>
                            <Modal.Dialog aria-label={t('config.history.text')} className='h-[75vh] max-h-125'>
                                {({ close }) =>
                                    selectedItem && (
                                        <>
                                            <Modal.Body className='grid grid-rows-[minmax(0,1fr)_auto_minmax(0,1fr)]'>
                                                <TextField
                                                    className='flex-1 min-h-0 flex flex-col'
                                                    aria-label={t('config.history.text')}
                                                    value={selectedItem.text}
                                                    onChange={(value) => {
                                                        setSelectItem({ ...selectedItem, text: value });
                                                    }}
                                                >
                                                    <TextArea
                                                        variant='secondary'
                                                        className='flex-1 min-h-0 resize-none outline-none'
                                                    />
                                                </TextField>
                                                <Surface variant='secondary' className='row-span-2 mt-4 grid min-h-0 min-w-0 grid-rows-subgrid rounded-field'>
                                                    <Tabs selectedKey={service} onSelectionChange={setService} className='contents'>
                                                        <Tabs.ListContainer className='overflow-x-auto rounded-t-field rounded-b-none'>
                                                            <Tabs.List aria-label={t('config.history.service')}>
                                                                {selectedItem.tabs.map(({ key, label, icon }) => (
                                                                    <Tabs.Tab key={key} id={key} className='flex items-center gap-1.5 rounded-field whitespace-nowrap'>
                                                                        {icon ? (
                                                                            <img src={icon} alt='' className='size-4 shrink-0' />
                                                                        ) : (
                                                                            <IconLanguage aria-hidden='true' className='size-4 shrink-0' />
                                                                        )}
                                                                        {label}
                                                                        <Tabs.Indicator className='rounded-field' />
                                                                    </Tabs.Tab>
                                                                ))}
                                                            </Tabs.List>
                                                        </Tabs.ListContainer>
                                                        {Object.keys(selectedItem.results).map((key) => (
                                                            <Tabs.Panel key={key} id={key} className='min-h-0 p-0'>
                                                                <TextField
                                                                    aria-label={t('config.history.result')}
                                                                    className='h-full flex flex-col'
                                                                    value={edits[key] ?? selectedItem.results[key]}
                                                                    onChange={(value) => setEdits((prev) => ({ ...prev, [key]: value }))}
                                                                >
                                                                    <TextArea variant='secondary' className='flex-1 min-h-0 resize-none rounded-t-none' />
                                                                </TextField>
                                                            </Tabs.Panel>
                                                        ))}
                                                    </Tabs>
                                                </Surface>
                                            </Modal.Body>
                                            <Modal.Footer className='flex justify-between'>
                                                <ButtonGroup>
                                                    {collectionServiceList &&
                                                        collectionServiceList.map((instanceKey) => {
                                                            return (
                                                                <Button
                                                                    key={instanceKey}
                                                                    isIconOnly
                                                                    variant='tertiary'
                                                                    onPress={async () => {
                                                                        if (
                                                                            getServiceSouceType(instanceKey) ===
                                                                            ServiceSourceType.PLUGIN
                                                                        ) {
                                                                            const pluginConfig =
                                                                                (await store.get(instanceKey)) ?? {};
                                                                            let [func, utils] = await invoke_plugin(
                                                                                'collection',
                                                                                getServiceName(instanceKey)
                                                                            );
                                                                            func(selectedItem.text, activeResult, {
                                                                                config: pluginConfig,
                                                                                utils,
                                                                            }).then(
                                                                                (_) => {
                                                                                    toast.success(
                                                                                        t('translate.add_collection_success')
                                                                                    );
                                                                                },
                                                                                (e) => {
                                                                                    toast.danger(e.toString());
                                                                                }
                                                                            );
                                                                        } else {
                                                                            const instanceConfig =
                                                                                (await store.get(instanceKey)) ?? {};
                                                                            builtinCollectionServices[
                                                                                getServiceName(instanceKey)
                                                                            ]
                                                                                .collection(
                                                                                    selectedItem.text,
                                                                                    activeResult,
                                                                                    {
                                                                                        config: instanceConfig,
                                                                                    }
                                                                                )
                                                                                .then(
                                                                                    (_) => {
                                                                                        toast.success(
                                                                                            t(
                                                                                                'translate.add_collection_success'
                                                                                            )
                                                                                        );
                                                                                    },
                                                                                    (e) => {
                                                                                        toast.danger(e.toString());
                                                                                    }
                                                                                );
                                                                        }
                                                                    }}
                                                                >
                                                                    <img
                                                                        src={
                                                                            getServiceSouceType(instanceKey) ===
                                                                            ServiceSourceType.PLUGIN
                                                                                ? pluginList['collection'][
                                                                                      getServiceName(instanceKey)
                                                                                  ].icon
                                                                                : builtinCollectionServices[
                                                                                      getServiceName(instanceKey)
                                                                                  ].info.icon
                                                                        }
                                                                        className='size-6'
                                                                    />
                                                                </Button>
                                                            );
                                                        })}
                                                </ButtonGroup>
                                                <Button
                                                    variant='primary'
                                                    onPress={async () => {
                                                        try {
                                                            await updateData();
                                                            close();
                                                        } catch (error) {
                                                            toast.danger(String(error));
                                                        }
                                                    }}
                                                >
                                                    {t('common.save')}
                                                </Button>
                                            </Modal.Footer>
                                        </>
                                    )
                                }
                            </Modal.Dialog>
                        </Modal.Container>
                    </Modal.Backdrop>
                </Modal>
            </div>
        )
    );
}
