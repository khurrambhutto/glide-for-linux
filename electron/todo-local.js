// Todo lists kept by Glide itself, for systems without QuickTodo (Linux). Same interface and
// list shape as quicktodo.js, so the Todo section works unchanged: edits are applied at once and
// saved to <userData>/todos.json.
const fs = require('fs');
const path = require('path');
const { JsonFile } = require('./store');

class LocalTodo {
  constructor({ dir, onChange }) {
    this.store = new JsonFile(path.join(dir, 'todos.json'), { lists: [{ name: 'Todo', items: [] }], current: 0 });
    this.onChange = onChange;
    this.pending = []; // nothing waits on another app here
    this.state = this.view();
  }

  view() {
    const d = this.store.data;
    if (!Array.isArray(d.lists) || !d.lists.length) d.lists = [{ name: 'Todo', items: [] }];
    const lists = d.lists.map((l) => ({
      name: String((l && l.name) || 'List'),
      items: (Array.isArray(l && l.items) ? l.items : []).filter((it) => it && typeof it.text === 'string' && it.text.trim()).map((it) => ({ text: it.text, done: !!it.done })),
    }));
    return { found: true, lists, current: Math.max(0, Math.min(lists.length - 1, Number(d.current) || 0)) };
  }

  start() { this.onChange(this.state); }

  /** { kind: 'add'|'toggle'|'delete', list, listName, text, done } */
  op(o) {
    if (!o || typeof o.text !== 'string' || !o.text.trim() || !['add', 'toggle', 'delete'].includes(o.kind)) return;
    const d = this.store.data;
    let l = d.lists[o.list | 0];
    if (!l || (o.listName && l.name !== o.listName)) l = d.lists.find((x) => x && x.name === o.listName) || l;
    if (!l) return;
    if (!Array.isArray(l.items)) l.items = [];
    if (o.kind === 'add') l.items.unshift({ text: o.text.trim(), done: false });
    else if (o.kind === 'toggle') {
      const it = l.items.find((x) => x && x.text === o.text && !!x.done === !o.done);
      if (it) it.done = !!o.done;
      l.items = [...l.items.filter((x) => !x.done), ...l.items.filter((x) => x.done)];
    } else if (o.kind === 'delete') {
      const i = l.items.findIndex((x) => x && x.text === o.text && !!x.done === !!o.done);
      if (i >= 0) l.items.splice(i, 1);
    }
    this.store.save(300);
    this.state = this.view();
    this.onChange(this.state);
  }

  commit() { return Promise.resolve(); }
  flushSoon() { this.store.flush(); }
  stop() { this.store.flush(); }
}

module.exports = { LocalTodo, exists: (dir) => fs.existsSync(path.join(dir, 'todos.json')) };
