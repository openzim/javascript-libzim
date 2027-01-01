import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Exercise the real message handler with a stand-in for the generated Embind module.
const worker = ['prejs_file_api.js', 'postjs_file_api.js']
    .map(file => readFileSync(new URL('../' + file, import.meta.url), 'utf8'))
    .join('\n');

function request(action, handle, follow = false, onReply) {
    let dispatch, reply;
    runInNewContext(worker, {
        self: { addEventListener(type, handler) { dispatch = handler; } },
        Module: { [action]: () => handle },
        Uint8Array
    });
    const port = {
        postMessage(message, transfer) {
            if (onReply) onReply(message, transfer);
            reply = message;
        }
    };
    dispatch({ data: { action, follow }, ports: [port] });
    return reply;
}

describe('Worker Embind handles', function() {
    for (const action of ['search', 'searchWithSnippets', 'suggest']) {
        it('releases each ' + action + ' result and then its vector', function() {
            const released = [];
            const vector = {
                size: () => 2,
                get: i => ({
                    getPath: () => 'path' + i,
                    getTitle: () => 'title' + i,
                    getSnippet() {
                        if (i === 1) throw new Error('no snippet');
                        return 'snippet';
                    },
                    getScore: () => 1,
                    getWordCount: () => 10,
                    delete: () => released.push(i)
                }),
                delete: () => released.push('vector')
            };
            const reply = request(action, vector);
            const results = action === 'suggest' ? reply.suggestions : reply.results;
            assert.equal(results[1].path, 'path1');
            if (action === 'searchWithSnippets') {
                assert.equal(results[0].snippet, 'snippet');
                assert.equal(results[1].snippet, '');
            }
            assert.deepEqual(released, [0, 1, 'vector']);
        });
    }

    it('releases the current result and vector if serialization fails', function() {
        const released = [];
        const vector = {
            size: () => 1,
            get: () => ({
                getPath() { throw new Error('bad path'); },
                delete: () => released.push('entry')
            }),
            delete: () => released.push('vector')
        };
        assert.throws(() => request('search', vector), /bad path/);
        assert.deepEqual(released, ['entry', 'vector']);
    });

    it('copies the blob bytes before releasing a followed redirect', function() {
        const released = [];
        const bytes = new Uint8Array([0, 128, 255]);
        const blob = {
            getContent: () => bytes,
            delete() {
                bytes.fill(0);
                released.push('blob');
            }
        };
        const item = {
            getData: () => blob,
            getMimetype: () => 'text/plain',
            delete: () => released.push('item')
        };
        const entry = {
            isRedirect: () => true,
            getItem: () => item,
            delete: () => released.push('entry')
        };
        const reply = request('getEntryByPath', entry, true, (message, transfer) => {
            assert.equal(transfer.length, 1);
            assert.equal(transfer[0], message.content.buffer);
            assert.notEqual(transfer[0], bytes.buffer);
        });
        assert.deepEqual(Array.from(reply.content), [0, 128, 255]);
        assert.equal(reply.isRedirect, true);
        assert.deepEqual(released, ['blob', 'item', 'entry']);
    });

    it('releases the item and entry when getting the blob fails', function() {
        const released = [];
        const entry = {
            isRedirect: () => false,
            getItem: () => ({
                getData() { throw new Error('bad blob'); },
                delete: () => released.push('item')
            }),
            delete: () => released.push('entry')
        };
        assert.throws(() => request('getEntryByPath', entry), /bad blob/);
        assert.deepEqual(released, ['item', 'entry']);
    });

    it('releases both entries for an unfollowed redirect', function() {
        const released = [];
        const entry = {
            isRedirect: () => true,
            getRedirectEntry: () => ({
                getPath: () => 'target',
                delete: () => released.push('target')
            }),
            delete: () => released.push('entry')
        };
        assert.equal(request('getEntryByPath', entry).redirectPath, 'target');
        assert.deepEqual(released, ['target', 'entry']);
    });
});

describe('Worker archive switching', function() {
    function createWorker() {
        let dispatch, current;
        const calls = [];
        const context = {
            self: { addEventListener(type, handler) { dispatch = handler; } },
            NODEFS: 'node',
            WORKERFS: 'worker',
            FS: {
                mkdir(path) { calls.push(['mkdir', path]); },
                mount(fs, opts, path) { calls.push([fs, opts.root || opts.files[0].name, path]); },
                unmount(path) { calls.push(['unmount', path]); }
            }
        };
        runInNewContext(worker, context);
        function init(file) {
            dispatch({
                data: { action: 'init', files: [file] },
                ports: [{ postMessage(message) { calls.push([file.name, message]); } }]
            });
        }
        function ready() {
            const runtime = context.Module;
            runtime.loadArchive = path => {
                if (path === '/work/bad.zim') throw new Error('bad archive');
                current = path;
                calls.push(['load', path]);
            };
            runtime._closeWorkerArchive = () => {
                calls.push(['close', current]);
                current = null;
            };
            runtime.getArticleCount = () => current === '/work/one.zim' ? 1 : 2;
            runtime.onRuntimeInitialized();
        }
        function count() {
            let reply;
            dispatch({
                data: { action: 'getArticleCount' },
                ports: [{ postMessage(value) { reply = value; } }]
            });
            return reply;
        }
        return { init, ready, count, calls, context };
    }

    it('uses one runtime and closes each archive before unmounting it', function() {
        const { init, ready, calls, context } = createWorker();
        init({ name: 'one.zim', path: '/data/one.zim', readMode: 'electron' });
        const runtime = context.Module;
        // Another file can arrive while the WASM module is still compiling.
        init({ name: 'two.zimaa' });
        assert.equal(context.Module, runtime);
        ready();
        init({ name: 'three.zim', path: '/other/three.zim', readMode: 'electron' });
        assert.equal(context.Module, runtime);
        assert.deepEqual(calls, [
            ['mkdir', '/work'],
            ['node', '/data/', '/work'],
            ['load', '/work/one.zim'],
            ['one.zim', 'runtime initialized'],
            ['close', '/work/one.zim'],
            ['unmount', '/work'],
            ['worker', 'two.zimaa', '/work'],
            ['load', '/work/two.zim'],
            ['two.zimaa', 'runtime initialized'],
            ['close', '/work/two.zim'],
            ['unmount', '/work'],
            ['node', '/other/', '/work'],
            ['load', '/work/three.zim'],
            ['three.zim', 'runtime initialized']
        ]);
    });

    it('unmounts a failed replacement and never answers from the previous archive', function() {
        const { init, ready, count, calls } = createWorker();
        init({ name: 'one.zim' });
        ready();
        assert.equal(count(), 1);
        assert.throws(() => init({ name: 'bad.zim' }), /bad archive/);
        assert.deepEqual(calls.at(-1), ['unmount', '/work']);
        assert.throws(count, /No archive loaded/);
        init({ name: 'two.zim' });
        assert.equal(count(), 2);
    });

    it('still opens the next queued archive if the first one fails', function() {
        const { init, ready, count, calls } = createWorker();
        init({ name: 'bad.zim' });
        init({ name: 'two.zim' });
        assert.throws(ready, /bad archive/);
        assert.deepEqual(calls.at(-1), ['two.zim', 'runtime initialized']);
        assert.equal(count(), 2);
    });
});
