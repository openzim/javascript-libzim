import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Exercise the real message handler with a stand-in for the generated Embind module.
const worker = ['prejs_file_api.js', 'postjs_file_api.js']
    .map(file => readFileSync(new URL('../' + file, import.meta.url), 'utf8'))
    .join('\n');

function request(action, handle, follow = false) {
    let dispatch, reply;
    runInNewContext(worker, {
        self: { addEventListener(type, handler) { dispatch = handler; } },
        Module: { [action]: () => handle },
        Uint8Array
    });
    dispatch({
        data: { action, follow },
        ports: [{ postMessage(message) { reply = message; } }]
    });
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
        const reply = request('getEntryByPath', entry, true);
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
