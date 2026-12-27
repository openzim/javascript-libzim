/**
 * Web Worker API for libzim JavaScript bindings
 * 
 * This file provides the pre-JS portion of the web worker that handles ZIM file operations.
 * It is concatenated with postjs_file_api.js during the Emscripten build process (see Makefile)
 * to create a complete web worker script that can be used with WebAssembly or asm.js builds.
 * 
 * Supported actions: getEntryByPath, search, searchWithSnippets, suggest, getArticleCount, init
 */

// Embind gives JS ownership of each wrapper, including the copies returned by vector.get().
function serializeResults(vector, serialize) {
    try {
        var count = vector.size();
        var results = new Array(count);
        for (var i = 0; i < count; i++) {
            var result = vector.get(i);
            try {
                results[i] = serialize(result, i);
            } finally {
                result.delete();
            }
        }
        return results;
    } finally {
        vector.delete();
    }
}

function serializeEntry(entry, follow) {
    if (!entry) {
        return { content: new Uint8Array(), mimetype: 'unknown', isRedirect: false };
    }

    var redirect, item, blob;
    try {
        var isRedirect = entry.isRedirect();
        if (isRedirect && !follow) {
            redirect = entry.getRedirectEntry();
            return { content: new Uint8Array(), isRedirect: true, redirectPath: redirect.getPath() };
        }
        item = entry.getItem(follow);
        blob = item.getData();
        // getContent() is a view into the native blob. Copy it before releasing the blob.
        var content = new Uint8Array(blob.getContent());
        return { content: content, mimetype: item.getMimetype(), isRedirect: isRedirect };
    } finally {
        if (blob) blob.delete();
        if (item) item.delete();
        if (redirect) redirect.delete();
        entry.delete();
    }
}

self.addEventListener('message', function(e) {
    var action = e.data.action;
    var path = e.data.path;
    var outgoingMessagePort = e.ports[0];
    console.debug('WebWorker called with action=' + action);
    
    // Retrieve content from ZIM archive by path
    if (action === 'getEntryByPath') {
        outgoingMessagePort.postMessage(serializeEntry(Module[action](path), e.data.follow));
    }
    // Full-text search across ZIM archive content (basic version - paths only)
    else if (action === 'search') {
        var text = e.data.text;
        var numResults = e.data.numResults || 50;
        var entries = Module[action](text, numResults);
        var serializedResults = serializeResults(entries, function(entry) {
            return {
                path: entry.getPath(),
                title: entry.getTitle(),
                snippet: null,
                score: null,
                wordCount: null
            };
        });
        console.debug('Found nb results = ' + serializedResults.length);
        outgoingMessagePort.postMessage({ results: serializedResults });
    }
    // Enhanced full-text search with content snippets
    else if (action === 'searchWithSnippets') {
        var text = e.data.text;
        var numResults = e.data.numResults || 50;
        try {
            var searchResults = Module['searchWithSnippets'](text, numResults);
            var serializedResults = serializeResults(searchResults, function(result, i) {
                try {
                    return {
                        path: result.getPath(),
                        title: result.getTitle(),
                        snippet: result.getSnippet(),
                        score: result.getScore(),
                        wordCount: result.getWordCount()
                    };
                } catch (error) {
                    console.warn('Error processing search result ' + i + ':', error);
                    // Include basic info even if snippet extraction fails
                    return {
                        path: result.getPath() || '',
                        title: result.getTitle() || '',
                        snippet: '',
                        score: 0,
                        wordCount: 0
                    };
                }
            });
            console.debug('Found nb search results with snippets = ' + serializedResults.length);
            outgoingMessagePort.postMessage({ results: serializedResults });
        } catch (error) {
            console.error('searchWithSnippets error:', error);
            outgoingMessagePort.postMessage({ results: [], error: error.message });
        }
    }
    // Title-based suggestions for autocomplete (faster than full-text search)
    else if (action === 'suggest') {
        var text = e.data.text;
        var numResults = e.data.numResults || 10;
        var suggestions = Module[action](text, numResults);
        var serializedSuggestions = serializeResults(suggestions, function(entry) {
            return { path: entry.getPath(), title: entry.getTitle() };
        });
        console.debug('Found nb suggestions = ' + serializedSuggestions.length);
        outgoingMessagePort.postMessage({ suggestions: serializedSuggestions });
    }
    // Get total number of articles in the ZIM archive
    else if (action === 'getArticleCount') {
        var articleCount = Module[action]();
        outgoingMessagePort.postMessage(articleCount);
    } 
    // Initialize the ZIM archive with file system mounting
    else if (action === 'init') {
        var files = e.data.files;
        var assemblerType = e.data.assemblerType || 'runtime';
        // When using split ZIM files, we need to remove the last two letters of the suffix (like .zimaa -> .zim)
        var baseZimFileName = files[0].name.replace(/\.zim..$/, '.zim');
        Module = {};
        Module['onRuntimeInitialized'] = function() {
            Module.loadArchive('/work/' + baseZimFileName);
            console.debug(assemblerType + ' initialized');
            outgoingMessagePort.postMessage('runtime initialized');
        };
        Module['arguments'] = [];
        for (let i = 0; i < files.length; i++) {
              Module['arguments'].push('/work/' + files[i].name);
        }
        // Mount file system for ZIM file access (Electron vs browser environments)
        Module['preRun'] = function() {
            FS.mkdir('/work');
            if (files[0].readMode === 'electron') {
                var path = files[0].path.replace(/[^\\/]+$/, '');
                FS.mount(NODEFS, {
                    root: path
                }, '/work');    
            } else {
                FS.mount(WORKERFS, {
                    files: files
                }, '/work');
            }
        };
        console.debug('baseZimFileName = ' + baseZimFileName);
        console.debug("Module['arguments'] = " + Module['arguments']);

        // File continues in postjs_file_api.js - handles invalid actions and closes the event listener
        // Between prejs and postjs: Emscripten injects the compiled WebAssembly/asm.js Module code and bindings
