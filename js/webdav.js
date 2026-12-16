;(function (global) {
    'use strict';

    const DEFAULT_FILENAME = 'n-tab-backup.json';
    const CHUNK_SIZE = 102400;
    const STATUS_KEY = 'handleWebdavStatus';
    const TIMEOUT_MS = 30000;
    const EXCLUDED_KEYS = [
        'gistLog',
        'handleGistStatus',
        'handleWebdavStatus',
        'giteeGistId',
        'giteeGistToken',
        'githubGistId',
        'githubGistToken',
        'webdavUrl',
        'webdavFilename',
        'webdavUsername',
        'webdavPassword',
        'webdavSkipAutoPush'
    ];

    function getStorage(keys) {
        return new Promise(function (resolve) {
            chrome.storage.local.get(keys, function (items) {
                resolve(items || {});
            });
        });
    }

    function setStorage(items) {
        return new Promise(function (resolve) {
            chrome.storage.local.set(items, function () {
                resolve();
            });
        });
    }

    function removeStorage(keys) {
        return new Promise(function (resolve) {
            if (!keys || keys.length === 0) {
                resolve();
                return;
            }
            chrome.storage.local.remove(keys, function () {
                resolve();
            });
        });
    }

    function i18n(key) {
        return chrome.i18n.getMessage(key) || key;
    }

    function nowStr() {
        return moment().format('YYYY-MM-DD HH:mm:ss');
    }

    function genObjectId() {
        let timestamp = (new Date().getTime() / 1000 | 0).toString(16);
        return timestamp + 'xxxxxxxxxxxxxxxx'.replace(/[x]/g, function () {
            return (Math.random() * 16 | 0).toString(16);
        }).toLowerCase();
    }

    function toBase64(str) {
        return btoa(unescape(encodeURIComponent(str)));
    }

    function configFromStorage(storage) {
        let s = storage || {};
        return {
            url: (s.webdavUrl || '').trim(),
            filename: (s.webdavFilename || '').trim() || DEFAULT_FILENAME,
            username: s.webdavUsername || '',
            password: s.webdavPassword || ''
        };
    }

    function hasConfigFromStorage(storage) {
        return configFromStorage(storage).url.length > 0;
    }

    function normalizeDirUrl(url) {
        let dir = (url || '').trim();
        if (dir && dir.charAt(dir.length - 1) !== '/') {
            dir += '/';
        }
        return dir;
    }

    function getFileUrl(config) {
        return normalizeDirUrl(config.url) + encodeURIComponent(config.filename || DEFAULT_FILENAME);
    }

    function authHeaders(config, extra) {
        let headers = Object.assign({}, extra || {});
        if (config.username) {
            headers['Authorization'] = 'Basic ' + toBase64(config.username + ':' + config.password);
        }
        return headers;
    }

    async function doFetch(url, options) {
        let controller = new AbortController();
        let timer = setTimeout(function () {
            controller.abort();
        }, TIMEOUT_MS);
        try {
            return await fetch(url, Object.assign({
                method: 'GET',
                cache: 'no-store',
                redirect: 'follow',
                credentials: 'omit'
            }, options || {}, {signal: controller.signal}));
        } catch (e) {
            let err = new Error(e && e.message ? e.message : 'network error');
            err.code = (e && e.name === 'AbortError') ? 'timeout' : 'network';
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    function fetchErrorToResult(e) {
        return {
            ok: false,
            error: (e && e.code) || 'network',
            detail: e && e.message ? e.message : ''
        };
    }

    function describeError(result) {
        switch (result && result.error) {
            case 'auth':
                return i18n('webdavAuthFailed');
            case 'not_found':
                return i18n('webdavFileNotFound');
            case 'dir_missing':
                return i18n('webdavDirMissing');
            case 'invalid_data':
                return i18n('webdavInvalidData');
            case 'timeout':
                return i18n('webdavTimeout');
            case 'network':
                return i18n('webdavNetworkError');
            case 'busy':
                return i18n('webdavBusy');
            case 'not_configured':
                return i18n('webdavConfigMissing');
            default:
                return (result && result.detail) ? result.detail : i18n('webdavPushFailed');
        }
    }

    // 组装上传数据，结构与 Gist 同步一致，并排除所有凭据与日志字段
    function buildPayload(items) {
        let data = Object.assign({}, items);
        let tabGroupsStr = '';
        if (data.tabGroups_num >= 1) {
            for (let i = 0; i < data.tabGroups_num; i++) {
                tabGroupsStr += data['tabGroups_' + i] || '';
            }
        }
        let delTabGroupsStr = '';
        if (data.del_tabGroups_num >= 1) {
            for (let i = 0; i < data.del_tabGroups_num; i++) {
                delTabGroupsStr += data['del_tabGroups_' + i] || '';
            }
        }
        Object.keys(data).forEach(function (key) {
            if (key.indexOf('tabGroups_') === 0 || key.indexOf('del_tabGroups_') === 0) {
                delete data[key];
            }
        });
        EXCLUDED_KEYS.forEach(function (key) {
            delete data[key];
        });
        if (tabGroupsStr.length > 0) {
            try {
                data.tabGroups = JSON.parse(tabGroupsStr);
            } catch (e) {
                data.tabGroups = [];
            }
        } else {
            data.tabGroups = [];
        }
        if (delTabGroupsStr.length > 0) {
            try {
                data.delTabGroups = JSON.parse(delTabGroupsStr);
            } catch (e) {
                data.delTabGroups = [];
            }
        } else {
            data.delTabGroups = [];
        }
        return data;
    }

    // 将远端数据写入本地分片，清理旧分片，并标记跳过下一次自动回传
    async function saveRemoteData(content) {
        let existing = await getStorage(null);
        let removeKeys = [];
        Object.keys(existing).forEach(function (key) {
            if (key.indexOf('tabGroups_') === 0 || key.indexOf('del_tabGroups_') === 0) {
                removeKeys.push(key);
            }
        });

        let writes = {webdavSkipAutoPush: true};
        let tabGroups = Array.isArray(content.tabGroups) ? content.tabGroups : [];
        let delTabGroups = Array.isArray(content.delTabGroups) ? content.delTabGroups : [];

        function writeShards(arr, prefix) {
            let str = JSON.stringify(arr);
            let i = 0;
            for (let pos = 0; pos < str.length; pos += CHUNK_SIZE) {
                writes[prefix + i] = str.substr(pos, CHUNK_SIZE);
                i++;
            }
            if (i === 0) {
                writes[prefix + 0] = '[]';
                i = 1;
            }
            writes[prefix + 'num'] = i;
        }

        writeShards(tabGroups, 'tabGroups_');
        writeShards(delTabGroups, 'del_tabGroups_');

        await removeStorage(removeKeys);
        await setStorage(writes);
    }

    async function acquireLock(statusType) {
        let storage = await getStorage(STATUS_KEY);
        let status = storage[STATUS_KEY];
        if (status && status.type && status.type !== 'IDLE') {
            if (nowStr() <= status.expireTime) {
                return false;
            }
        }
        let map = {};
        map[STATUS_KEY] = {
            type: statusType,
            expireTime: moment().add(1, 'minutes').format('YYYY-MM-DD HH:mm:ss')
        };
        await setStorage(map);
        return true;
    }

    async function releaseLock() {
        let map = {type: 'IDLE', expireTime: nowStr()};
        await setStorage({handleWebdavStatus: map});
    }

    async function appendLog(type, logs) {
        let storage = await getStorage('gistLog');
        let arr = Array.isArray(storage.gistLog) ? storage.gistLog : [];
        arr.unshift({
            id: genObjectId(),
            handleGistType: type,
            handleGistLogs: logs.slice()
        });
        if (arr.length > 100) {
            arr.length = 100;
        }
        await setStorage({gistLog: arr});
    }

    async function doPush(config, logs) {
        let payload = buildPayload(await getStorage(null));
        let body = JSON.stringify(payload);
        let putHeaders = authHeaders(config, {'Content-Type': 'application/json; charset=utf-8'});
        let doPut = function () {
            return doFetch(getFileUrl(config), {method: 'PUT', headers: putHeaders, body: body});
        };

        let resp = await doPut();
        if (resp.status === 409) {
            logs.push(i18n('webdavDirMissing'));
            let dirUrl = normalizeDirUrl(config.url).replace(/\/+$/, '');
            let mk = await doFetch(dirUrl, {method: 'MKCOL', headers: authHeaders(config, {})});
            if (mk.status !== 200 && mk.status !== 201 && mk.status !== 405) {
                return {ok: false, error: 'dir_missing', detail: 'HTTP ' + mk.status};
            }
            logs.push(i18n('webdavDirCreated'));
            resp = await doPut();
        }
        if (resp.status === 401 || resp.status === 403) {
            return {ok: false, error: 'auth', detail: 'HTTP ' + resp.status};
        }
        if (resp.status >= 200 && resp.status < 300) {
            return {ok: true};
        }
        return {ok: false, error: 'http', detail: 'HTTP ' + resp.status};
    }

    async function doPull(config, logs) {
        let resp = await doFetch(getFileUrl(config), {method: 'GET', headers: authHeaders(config, {})});
        if (resp.status === 401 || resp.status === 403) {
            return {ok: false, error: 'auth', detail: 'HTTP ' + resp.status};
        }
        if (resp.status === 404) {
            return {ok: false, error: 'not_found', detail: 'HTTP 404'};
        }
        if (!resp.ok) {
            return {ok: false, error: 'http', detail: 'HTTP ' + resp.status};
        }
        let text = await resp.text();
        let data;
        try {
            data = JSON.parse(text);
        } catch (e) {
            return {ok: false, error: 'invalid_data', detail: 'JSON parse error'};
        }
        if (!data || typeof data !== 'object' || !Array.isArray(data.tabGroups)) {
            return {ok: false, error: 'invalid_data', detail: 'tabGroups missing'};
        }
        if (data.delTabGroups !== undefined && !Array.isArray(data.delTabGroups)) {
            return {ok: false, error: 'invalid_data', detail: 'delTabGroups invalid'};
        }
        logs.push(i18n('webdavWriteLocal'));
        await saveRemoteData(data);
        return {
            ok: true,
            tabGroups: data.tabGroups.length,
            delTabGroups: (data.delTabGroups || []).length
        };
    }

    async function pushLocalToWebdav(options) {
        let source = (options && options.source) || 'manual';
        let storage = await getStorage(null);
        let config = configFromStorage(storage);
        if (!config.url) {
            return {ok: false, error: 'not_configured'};
        }
        if (!(await acquireLock(i18n('webdavPushing')))) {
            return {ok: false, error: 'busy'};
        }

        let logs = [];
        logs.push(i18n('start') + nowStr());
        logs.push(source === 'auto' ? i18n('autoPushToWebdav') : i18n('clickPushToWebdav'));
        logs.push(i18n('startPushToWebdavTask'));

        let result;
        try {
            result = await doPush(config, logs);
        } catch (e) {
            result = fetchErrorToResult(e);
        }

        if (result.ok) {
            logs.push(i18n('webdavPushSuccess'));
        } else {
            logs.push(i18n('webdavPushFailed') + '-->' + describeError(result));
        }
        logs.push(i18n('endPushToWebdavTask'));
        logs.push(i18n('end') + nowStr());

        await appendLog(source === 'auto' ? i18n('autoPushToWebdav') : i18n('clickPushToWebdav'), logs);
        await releaseLock();
        return result;
    }

    async function pullFromWebdav() {
        let storage = await getStorage(null);
        let config = configFromStorage(storage);
        if (!config.url) {
            return {ok: false, error: 'not_configured'};
        }
        if (!(await acquireLock(i18n('webdavPulling')))) {
            return {ok: false, error: 'busy'};
        }

        let logs = [];
        logs.push(i18n('start') + nowStr());
        logs.push(i18n('clickPullFromWebdav'));
        logs.push(i18n('startPullFromWebdavTask'));

        let result;
        try {
            result = await doPull(config, logs);
        } catch (e) {
            result = fetchErrorToResult(e);
        }

        if (result.ok) {
            logs.push(i18n('webdavPullSuccess'));
        } else {
            logs.push(i18n('webdavPullFailed') + '-->' + describeError(result));
        }
        logs.push(i18n('endPullFromWebdavTask'));
        logs.push(i18n('end') + nowStr());

        await appendLog(i18n('clickPullFromWebdav'), logs);
        await releaseLock();
        return result;
    }

    async function testConnection(override) {
        let config;
        if (override) {
            config = configFromStorage(override);
        } else {
            config = configFromStorage(await getStorage(null));
        }
        if (!config.url) {
            return {ok: false, error: 'not_configured'};
        }
        try {
            let dirUrl = normalizeDirUrl(config.url);
            let resp = await doFetch(dirUrl, {method: 'PROPFIND', headers: authHeaders(config, {'Depth': '0'})});
            if (resp.status === 405 || resp.status === 501) {
                // 部分服务不支持 PROPFIND，退化为 GET 文件判断服务器与认证是否可用
                resp = await doFetch(getFileUrl(config), {method: 'GET', headers: authHeaders(config, {})});
                if (resp.ok || resp.status === 404) {
                    return {ok: true};
                }
            }
            if (resp.status === 401 || resp.status === 403) {
                return {ok: false, error: 'auth', detail: 'HTTP ' + resp.status};
            }
            if (resp.status === 404) {
                return {ok: false, error: 'dir_missing', detail: 'HTTP 404'};
            }
            if (resp.status >= 200 && resp.status < 300) {
                return {ok: true};
            }
            return {ok: false, error: 'http', detail: 'HTTP ' + resp.status};
        } catch (e) {
            return fetchErrorToResult(e);
        }
    }

    global.WebDavSync = {
        DEFAULT_FILENAME: DEFAULT_FILENAME,
        hasConfigFromStorage: hasConfigFromStorage,
        configFromStorage: configFromStorage,
        describeError: describeError,
        pushLocalToWebdav: pushLocalToWebdav,
        pullFromWebdav: pullFromWebdav,
        testConnection: testConnection
    };
})(typeof self !== 'undefined' ? self : window);
