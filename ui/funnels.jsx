import React, { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowLeft,
  Plus,
  ChevronUp,
  ChevronDown,
  Trash2,
  Monitor,
  Smartphone,
  GripVertical,
  Search,
} from 'lucide-react';
const address = (p) => p.host + p.path;
const section = (kind = 'text') =>
  kind === 'button' ? { kind, text: 'Get in touch', target: '/forms/contact' } : { kind, text: '' };
async function request(p) {
  const r = await fetch(
    '/admin/api/funnels',
    p
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) }
      : {},
  );
  if (!r.ok)
    throw Error(
      r.status === 409
        ? 'Address taken or changed elsewhere. Reload before retrying.'
        : 'Could not ' + (p ? 'save. Check your page and address.' : 'load pages. Check your session.'),
    );
  return r.json();
}
function App() {
  const [data, set] = useState(),
    [edit, change] = useState(),
    [dirty, mark] = useState(false),
    [query, search] = useState(''),
    [status, say] = useState(''),
    [busy, lock] = useState(false),
    [mobile, phone] = useState(false),
    [drag, grab] = useState(null);
  useEffect(() => {
    request()
      .then(set)
      .catch((e) => say(e.message));
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  if (!data) return <p role="status">{status || 'Loading funnels…'}</p>;
  const { pages, targets, hosts } = data;
  function open(p) {
    if (dirty && !confirm('Discard unsaved changes?')) return;
    change(p);
    say('');
    mark(false);
  }
  function update(diff) {
    change({ ...edit, ...diff });
    mark(true);
    say('');
  }
  const list = pages.filter((p) =>
    (address(p) + ' ' + p.title).toLowerCase().includes(query.toLowerCase()),
  );
  const blocks = edit?.blocks || [];
  const alter = (i, d) => update({ blocks: blocks.map((b, j) => (i === j ? { ...b, ...d } : b)) });
  function move(i, j) {
    if (i === null || i === j || j < 0 || j >= blocks.length) return;
    const arr = [...blocks];
    arr.splice(j, 0, ...arr.splice(i, 1));
    update({ blocks: arr });
  }
  async function save(e) {
    e.preventDefault();
    lock(true);
    try {
      const next = await request(edit);
      set(next);
      change(next.pages.find((p) => address(p) === address(edit)));
      mark(false);
      say('Draft saved');
    } catch (e) {
      say(e.message);
    } finally {
      lock(false);
    }
  }
  const fixed = edit?.source || edit?.revision;
  return (
    <>
      <header>
        <a href="/admin/">
          <ArrowLeft /> CRM
        </a>
        <strong>Funnels</strong>
        <a href="/admin/forms">Forms</a>
        <a href="/admin/landing-pages">Archive</a>
        <button
          disabled={busy}
          className="primary"
          onClick={() =>
            open({
              title: 'New page',
              host: hosts[0],
              path: '/new-page',
              blocks: [section(), section('button')],
              revision: 0,
            })
          }
        >
          <Plus /> New page
        </button>
      </header>
      <main>
        <aside>
          <h2>Pages · {list.length}</h2>
          <label className="search">
            <Search />
            <input
              type="search"
              placeholder="Find a page"
              aria-label="Find a page"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          </label>
          {hosts.map((h) => {
            const group = list.filter((p) => p.host === h);
            return group.length ? (
              <section key={h}>
                <h3>{h}</h3>
                {group.map((p) => (
                  <button
                    key={p.path}
                    disabled={busy}
                    aria-pressed={!!edit && address(edit) === address(p)}
                    onClick={() => open(p)}
                  >
                    {p.title}
                    <small>
                      {p.path} · {p.revision ? 'Saved' : 'Candidate'}
                    </small>
                  </button>
                ))}
              </section>
            ) : null;
          })}
          {!list.length && (
            <p>
              {pages.length ? 'No matching pages.' : 'No archive connected. Create a page to begin.'}
            </p>
          )}
        </aside>
        {edit ? (
          <>
            <form onSubmit={save}>
              <fieldset disabled={busy}>
                <div className="row">
                  <strong>Page editor</strong>
                  <button className="primary" disabled={!dirty}>
                    Save draft
                  </button>
                </div>
                <p role="status">
                  {status || (dirty ? 'Unsaved changes' : 'Private draft · No live changes')}
                </p>
                <label>
                  Domain
                  <select
                    disabled={!!fixed}
                    value={edit.host}
                    onChange={(e) => update({ host: e.target.value })}
                  >
                    {hosts
                      .filter((h) => fixed || !h.startsWith('bye.'))
                      .map((h) => (
                        <option key={h}>{h}</option>
                      ))}
                  </select>
                </label>
                <label>
                  Page path
                  <input
                    disabled={!!fixed}
                    required
                    pattern="/[a-z0-9\-]*"
                    value={edit.path}
                    onChange={(e) => update({ path: e.target.value })}
                  />
                </label>
                <label>
                  Page title
                  <input
                    required
                    maxLength={120}
                    value={edit.title}
                    onChange={(e) => update({ title: e.target.value })}
                  />
                </label>
                {blocks.map((b, i) => (
                  <article
                    key={i}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      move(drag, i);
                      grab(null);
                    }}
                  >
                    <div className="row">
                      <span draggable onDragStart={() => grab(i)} onDragEnd={() => grab(null)}>
                        <GripVertical />
                        {b.kind}
                      </span>
                      <button
                        type="button"
                        aria-label="Move up"
                        disabled={!i}
                        onClick={() => move(i, i - 1)}
                      >
                        <ChevronUp />
                      </button>
                      <button
                        type="button"
                        aria-label="Move down"
                        disabled={i === blocks.length - 1}
                        onClick={() => move(i, i + 1)}
                      >
                        <ChevronDown />
                      </button>
                      <button
                        type="button"
                        aria-label="Remove section"
                        disabled={blocks.length === 1 || b.target === '/unsubscribe'}
                        onClick={() => update({ blocks: blocks.filter((_, j) => j !== i) })}
                      >
                        <Trash2 />
                      </button>
                    </div>
                    <textarea
                      aria-label={b.kind + ' ' + (i + 1)}
                      required
                      maxLength={b.kind === 'text' ? 3000 : 120}
                      rows={b.kind === 'text' ? 4 : 2}
                      value={b.text}
                      onChange={(e) => alter(i, { text: e.target.value })}
                    />
                    {b.target && (
                      <label>
                        Destination
                        <select
                          disabled={edit.host.startsWith('bye.')}
                          value={b.target}
                          onChange={(e) => alter(i, { target: e.target.value })}
                        >
                          {Object.entries(targets)
                            .filter(([key]) => key !== '/next/' + address(edit))
                            .map(([key, label]) => (
                              <option key={key} value={key}>
                                {key.split('/')[1]} · {label}
                              </option>
                            ))}
                        </select>
                      </label>
                    )}
                  </article>
                ))}
                <div className="add">
                  {['heading', 'text', 'button'].map((k) => (
                    <button
                      type="button"
                      disabled={blocks.length >= 30 || (k === 'button' && edit.host.startsWith('bye.'))}
                      key={k}
                      onClick={() => update({ blocks: [...blocks, section(k)] })}
                    >
                      <Plus />
                      {k}
                    </button>
                  ))}
                </div>
              </fieldset>
            </form>
            <div className="canvas">
              <div className="row">
                <strong>Preview</strong>
                {fixed && !dirty && (
                  <a
                    target="_blank"
                    rel="noopener noreferrer"
                    href={'/admin/funnels/preview?key=' + encodeURIComponent(address(edit))}
                  >
                    Open page
                  </a>
                )}
                <button aria-label="Desktop" aria-pressed={!mobile} onClick={() => phone(false)}>
                  <Monitor />
                </button>
                <button aria-label="Mobile" aria-pressed={mobile} onClick={() => phone(true)}>
                  <Smartphone />
                </button>
              </div>
              <div className={mobile ? 'paper phone' : 'paper'}>
                <b>Fenn Digital</b>
                <h1>{edit.title}</h1>
                {blocks.map((b, i) =>
                  b.kind === 'text' ? (
                    <p key={i}>{b.text}</p>
                  ) : b.kind === 'heading' ? (
                    <h2 key={i}>{b.text}</h2>
                  ) : (
                    <div key={i}>
                      <span className="primary">{b.text}</span>
                      <small>{b.target}</small>
                      {b.target.startsWith('/next/') && (
                        <button
                          onClick={() => open(pages.find((p) => '/next/' + address(p) === b.target))}
                        >
                          View next page
                        </button>
                      )}
                    </div>
                  ),
                )}
              </div>
              <p>Preview only. Check every destination before release.</p>
            </div>
          </>
        ) : (
          <div className="empty">
            <h1>Build your next page</h1>
            <p>Select a page to edit or create a new draft.</p>
          </div>
        )}
      </main>
    </>
  );
}
createRoot(document.getElementById('studio')).render(<App />);
