// @ts-check
'use strict';

const { promisify } = require('node:util');
const LOAD_COLLECTIONS = 4;
const UNLOCK = 4;

/** @param {string} username */
function createLinuxKeyring(username) {
  const koffi = require('koffi');
  const secret = koffi.load('libsecret-1.so.0');
  const glib = koffi.load('libglib-2.0.so.0');
  const gio = koffi.load('libgio-2.0.so.0');
  const gobject = koffi.load('libgobject-2.0.so.0');
  const listNode = koffi.struct({ data: 'void *', next: 'void *', prev: 'void *' });
  const newAttributes = glib.func('void *g_hash_table_new_full(void *, void *, void *, void *)');
  const insert = glib.func('int g_hash_table_insert(void *, void *, void *)');
  const unrefAttributes = glib.func('void g_hash_table_unref(void *)');
  const duplicate = glib.func('void *g_strdup(const char *)');
  const freeError = glib.func('void g_error_free(void *)');
  const freeList = glib.func('void g_list_free_full(void *, void *)');
  const unref = gobject.func('void g_object_unref(void *)');
  const unrefPointer = gobject.symbol('g_object_unref');
  const newCancellable = gio.func('void *g_cancellable_new()');
  const cancel = gio.func('void g_cancellable_cancel(void *)');
  const collectionPath = gio.func('const char *g_dbus_proxy_get_object_path(void *)');
  const getService = secret.func('void *secret_service_get_sync(int, void *, _Out_ void **)');
  const getCollections = secret.func('void *secret_service_get_collections(void *)');
  const getDefault = secret.func('void *secret_collection_for_alias_sync(void *, const char *, int, void *, _Out_ void **)');
  const search = secret.func('void *secret_collection_search_sync(void *, void *, void *, int, void *, _Out_ void **)');
  const loadSecret = secret.func('int secret_item_load_secret_sync(void *, void *, _Out_ void **)');
  const getValue = secret.func('void *secret_item_get_secret(void *)');
  const text = secret.func('const char *secret_value_get_text(void *)');
  const freeValue = secret.func('void secret_value_unref(void *)');
  const store = secret.func('int secret_password_storev_sync(void *, void *, const char *, const char *, const char *, void *, _Out_ void **)');

  /** @param {any} fn @param {...any} args */
  async function call(fn, ...args) {
    const handle = newCancellable();
    const error = [null];
    const timer = setTimeout(() => cancel(handle), 4000);
    try {
      const result = await promisify(fn.async)(...args, handle, error);
      if (error[0]) throw new Error('Secret Service request failed');
      return result;
    } finally {
      clearTimeout(timer);
      if (error[0]) freeError(error[0]);
      unref(handle);
    }
  }

  /** @param {(collection: any, attributes: any) => Promise<any>} operation */
  async function withCollection(operation) {
    const service = await call(getService, LOAD_COLLECTIONS);
    if (!service) throw new Error('Secret Service is unavailable');
    const collections = getCollections(service);
    let defaultCollection;
    const free = glib.symbol('g_free');
    const attributes = newAttributes(glib.symbol('g_str_hash'), glib.symbol('g_str_equal'), free, free);
    insert(attributes, duplicate('service'), duplicate('gemini'));
    insert(attributes, duplicate('username'), duplicate(username));
    try {
      for (let pointer = collections; pointer;) {
        const { data, next } = koffi.decode(pointer, listNode);
        // go-keyring prefers the login collection and otherwise uses the default alias.
        if (collectionPath(data) === '/org/freedesktop/secrets/collection/login') return await operation(data, attributes);
        pointer = next;
      }
      defaultCollection = await call(getDefault, service, 'default', 0);
      if (!defaultCollection) throw new Error('No Secret Service collection');
      return await operation(defaultCollection, attributes);
    } finally {
      if (collections) freeList(collections, unrefPointer);
      if (defaultCollection) unref(defaultCollection);
      unrefAttributes(attributes);
      unref(service);
    }
  }

  return {
    read: () => withCollection(async (collection, attributes) => {
      // libsecret's combined search can load secrets without forwarding the cancellable.
      const matches = await call(search, collection, null, attributes, UNLOCK);
      const location = collectionPath(collection);
      if (!matches) return { contents: null, collection: location };
      let value;
      try {
        const item = koffi.decode(matches, listNode).data;
        if (!await call(loadSecret, item)) throw new Error('Secret Service item is locked');
        value = getValue(item);
        if (!value) throw new Error('Secret Service item is locked');
        return { contents: text(value), collection: location };
      } finally {
        if (value) freeValue(value);
        freeList(matches, unrefPointer);
      }
    }),
    write: (/** @type {string} */ contents, /** @type {string | undefined} */ checked = undefined) => withCollection(async (collection, attributes) => {
      if (!checked || collectionPath(collection) !== checked) {
        throw Object.assign(new Error('Secret Service collection changed'), { code: 'cliLoginChanged' });
      }
      if (!await call(store, null, attributes, checked, `Password for ${username} on gemini`, contents)) {
        throw new Error('Secret Service write failed');
      }
    })
  };
}

module.exports = { createLinuxKeyring };
