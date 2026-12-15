import {useEffect, useState, type CSSProperties, useCallback} from 'react';
import {
  Ban,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  MoreHorizontal,
  Plus,
  RotateCw,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import {createAlias, createMailbox, createSendDns, deleteAlias, deleteMailbox, fetchAccountAccess, fetchAliases, fetchMailboxes, getSendConfig, getSendStatus, grantAccountAccess, putSendConfig, revokeAccessGrant, sendTestEmail, setMailboxDisabled, verifySend, type ApiAccountAccess, type ApiAccountFolder, type ApiAlias, type ApiMailbox, type DnsRecord, type DnsSetupResult, type MailboxPermission, type MailboxRoleType, type SendConfig, type SendProvider, type SendStatus, type VerifySummary, getAppPasswords, createAppPassword, revokeAppPassword, type AppPassword, inviteAccount, resetAccountPassword} from '../api';

const FIELD: CSSProperties = {
  height: 30,
  width: '100%',
  border: '1px solid var(--line)',
  borderRadius: 8,
  padding: '0 9px',
  fontSize: 12.5,
  color: 'var(--ink)',
  background: 'var(--surface)',
  outline: 'none',
};

const LABEL: CSSProperties = {
  display: 'block',
  fontSize: 10,
  letterSpacing: '.1em',
  textTransform: 'uppercase',
  color: 'var(--ink3)',
  fontWeight: 700,
  marginBottom: 5,
};

const ROW: CSSProperties = {marginBottom: 10};

/** Compact field/select for the narrow mailbox drawer. */
const FIELD_SM: CSSProperties = {
  height: 26,
  width: '100%',
  border: '1px solid var(--line)',
  borderRadius: 7,
  padding: '0 6px',
  fontSize: 11,
  color: 'var(--ink)',
  background: 'var(--surface)',
  outline: 'none',
};

const MONO: CSSProperties = {
  fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
  fontSize: 11,
  wordBreak: 'break-all',
  color: 'var(--ink2)',
};

const RECORD_GRID = '64px 52px minmax(120px,1.1fr) minmax(160px,1.7fr) 42px 56px';

interface Notice {
  tone: 'ok' | 'warn' | 'error';
  text: string;
}


function timeLabel(value: number | null): string {
  if (!value) return 'never';
  return new Date(value).toLocaleString();
}

function statusBadge(status: string): {label: string; className: string} {
  switch (status) {
    case 'verified':
      return {label: 'verified', className: 'ok'};
    case 'pending':
    case 'not_started':
      return {label: status.replace('_', ' '), className: 'warn'};
    case 'failure':
    case 'temporary_failure':
      return {label: status.replace('_', ' '), className: 'warn'};
    default:
      return {label: status, className: ''};
  }
}

function recordKey(record: DnsRecord): string {
  return `${record.type}|${record.name}|${record.value}`;
}


function fmtDate(ts: number | null): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleDateString('ro-RO', {day: 'numeric', month: 'short', year: 'numeric'});
}

function AppPasswordsBlock() {
  const [items, setItems] = useState<AppPassword[]>([]);
  const [created, setCreated] = useState<string | null>(null);
  const [label, setLabel] = useState('Apple Mail');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setItems(await getAppPasswords());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setBusy(true);
    setNotice(null);
    const result = await createAppPassword(label.trim() || 'App password');
    setBusy(false);
    if (!result) {
      setNotice('Nu am putut crea parola. Încearcă din nou.');
      return;
    }
    setCreated(result.password);
    await load();
  }

  async function revoke(id: string) {
    if (!(await revokeAppPassword(id))) {
      setNotice('Revocarea a eșuat.');
      return;
    }
    await load();
  }

  return (
    <div style={{marginTop: 28}}>
      <div style={{display: 'flex', alignItems: 'center', gap: 10}}>
        <h1 style={{fontSize: 16, margin: 0, letterSpacing: '-.02em'}}>App passwords</h1>
        <span className="badge neutral">{items.length}</span>
        <div style={{flex: 1}} />
        <span className="tiny">Pentru Apple Mail / iPhone (IMAP + SMTP)</span>
      </div>

      <div style={{display: 'flex', gap: 8, marginTop: 12, alignItems: 'center'}}>
        <input
          style={{width: 240, height: 30, border: '1px solid #DBDBDE', borderRadius: 8, padding: '0 9px', fontSize: 12.5, color: 'var(--ink)', background: '#fff'}}
          value={label}
          onChange={event => setLabel(event.target.value)}
          placeholder="Etichetă (ex. Apple Mail)"
        />
        <button className="btn primary sm" disabled={busy} onClick={() => void create()}>
          {busy ? 'Creating…' : 'Create password'}
        </button>
        {notice ? <span className="tiny" style={{color: '#A61E27'}}>{notice}</span> : null}
      </div>

      {created ? (
        <div style={{marginTop: 12, border: '1px solid #E7E7E9', borderRadius: 10, padding: 12, background: '#FAFBFF'}}>
          <div className="tiny" style={{fontWeight: 700}}>Copiază parola acum — nu mai e afișată</div>
          <div style={{display: 'flex', gap: 8, alignItems: 'center', marginTop: 6}}>
            <code style={{fontSize: 13, fontWeight: 700, letterSpacing: '.02em'}}>{created}</code>
            <button className="btn secondary sm" onClick={() => navigator.clipboard?.writeText(created)}>
              <Copy size={13} strokeWidth={1.7} aria-hidden />
              Copy
            </button>
            <button className="btn ghost sm" onClick={() => setCreated(null)}>Done</button>
          </div>
          <div className="tiny" style={{marginTop: 6}}>
            IMAP: acest server, port 1143 (993 cu TLS) · SMTP: port 2587 · user: adresa ta.
          </div>
        </div>
      ) : null}

      <div className="mtable" style={{marginTop: 12}}>
        <div className="mhead" style={{gridTemplateColumns: '1.2fr .8fr .8fr .8fr 70px'}}>
          <span>Label</span><span>Protocols</span><span>Created</span><span>Last used</span><span />
        </div>
        {items.length === 0 ? (
          <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
            Nicio parolă de aplicație încă.
          </div>
        ) : (
          items.map(item => (
            <div key={item.id} className="mrow2" style={{gridTemplateColumns: '1.2fr .8fr .8fr .8fr 70px', cursor: 'default'}}>
              <span className="nm2">{item.label}</span>
              <span className="tiny">{item.protocols.join(', ')}</span>
              <span className="tiny">{fmtDate(item.createdAt)}</span>
              <span className="tiny">{fmtDate(item.lastUsedAt)}</span>
              <button className="btn ghost sm" onClick={() => void revoke(item.id)}>Revoke</button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/**
 * Inbound aliases: which address (exact, or `*@domain` catch-all) delivers into
 * which mailbox. Data is server-side (GET/POST/DELETE /api/aliases); an unknown
 * recipient is rejected by SMTP with 550, so this table is the allow-list.
 */
function AliasesBlock({mailboxes}: {mailboxes: ApiMailbox[]}) {
  const [items, setItems] = useState<ApiAlias[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [address, setAddress] = useState('');
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const load = useCallback(async () => {
    const data = await fetchAliases();
    setItems(data);
    setLoadError(data === null);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Preselect the first real mailbox as the default target.
  useEffect(() => {
    setAccountId(current => {
      if (current.length > 0 && mailboxes.some(item => item.id === current)) return current;
      return mailboxes.find(item => !item.disabled)?.id ?? mailboxes[0]?.id ?? '';
    });
  }, [mailboxes]);

  async function add(): Promise<void> {
    if (busy) return;
    const value = address.trim();
    if (value.length === 0 || accountId.length === 0) {
      setNotice({tone: 'error', text: 'Enter an address and pick a target mailbox.'});
      return;
    }
    setBusy(true);
    setNotice(null);
    const result = await createAlias({address: value, accountId});
    setBusy(false);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setAddress('');
    setNotice({
      tone: 'ok',
      text: `${result.data.item.address} → ${result.data.item.accountEmail}${
        result.data.item.catchAll ? ' (catch-all)' : ''
      }.`,
    });
    await load();
  }

  async function remove(item: ApiAlias): Promise<void> {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    const result = await deleteAlias(item.id);
    setBusy(false);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setNotice({tone: 'ok', text: `${item.address} removed.`});
    await load();
  }

  const rows = items ?? [];

  return (
    <div style={{marginTop: 28}}>
      <div style={{display: 'flex', alignItems: 'center', gap: 10}}>
        <h1 style={{fontSize: 16, margin: 0, letterSpacing: '-.02em'}}>Aliases</h1>
        <span className="badge">{rows.length}</span>
        <div style={{flex: 1}} />
        <span className="tiny">Inbound addresses · enter *@domain for a catch-all</span>
      </div>

      <div style={{display: 'flex', gap: 8, marginTop: 12, alignItems: 'center', flexWrap: 'wrap'}}>
        <input
          style={{...FIELD, width: 260}}
          value={address}
          onChange={event => setAddress(event.target.value)}
          placeholder="support@localhost or *@localhost"
          spellCheck={false}
        />
        <select
          style={{...FIELD, width: 240}}
          value={accountId}
          onChange={event => setAccountId(event.target.value)}>
          {mailboxes.length === 0 ? (
            <option value="">No mailboxes yet</option>
          ) : (
            mailboxes.map(item => (
              <option key={item.id} value={item.id}>
                {item.address}
                {item.disabled ? ' (disabled)' : ''}
              </option>
            ))
          )}
        </select>
        <button className="btn primary sm" disabled={busy} onClick={() => void add()}>
          {busy ? 'Saving…' : 'Add alias'}
        </button>
        {notice ? (
          <span className="tiny" style={{color: notice.tone === 'error' ? '#A61E27' : 'var(--ink3)'}}>
            {notice.text}
          </span>
        ) : null}
      </div>

      <div className="mtable" style={{marginTop: 12}}>
        <div className="mhead" style={{gridTemplateColumns: '1.4fr 1.4fr .7fr .8fr 70px'}}>
          <span>Address</span><span>Target</span><span>Kind</span><span>Created</span><span />
        </div>
        {loadError && items === null ? (
          <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--error)'}}>
            Could not load aliases from the API.
          </div>
        ) : items === null ? (
          <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
            Loading aliases…
          </div>
        ) : rows.length === 0 ? (
          <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
            No aliases yet — mail to an unknown address is rejected with 550.
          </div>
        ) : (
          rows.map(item => (
            <div
              key={item.id}
              className="mrow2"
              style={{gridTemplateColumns: '1.4fr 1.4fr .7fr .8fr 70px', cursor: 'default'}}>
              <span className="nm2">{item.address}</span>
              <span className="tiny">
                {item.accountEmail}
                {item.mailboxName ? ` · ${item.mailboxName}` : ''}
              </span>
              <span>
                {item.catchAll ? <span className="badge info">catch-all</span> : <span className="badge">exact</span>}
              </span>
              <span className="tiny">{fmtDate(item.createdAt)}</span>
              <button className="btn ghost sm" disabled={busy} onClick={() => void remove(item)}>
                <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                Delete
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

const PERMISSION_OPTIONS: ReadonlyArray<{value: MailboxPermission; label: string}> = [
  {value: 'read', label: 'read'},
  {value: 'read_write', label: 'read + write'},
  {value: 'manage', label: 'manage'},
];

/**
 * Sharing ACL for one mailbox: who may read/write it, and at what level — either
 * account-wide or scoped to one folder.
 *
 * Server-side (`GET/POST/DELETE /api/admin/accounts/:id/access`): owner/admin
 * sessions, or a member holding `manage` on the mailbox (or on a folder, in which
 * case the server only exposes those folders). Rows stay one line: user + folder,
 * permission select, ✕.
 */
function AccessBlock({mailbox, accounts}: {mailbox: ApiMailbox; accounts: ApiMailbox[]}) {
  const [items, setItems] = useState<ApiAccountAccess[] | null>(null);
  const [folders, setFolders] = useState<ApiAccountFolder[]>([]);
  const [scope, setScope] = useState<'account' | 'folders'>('account');
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [addUserId, setAddUserId] = useState('');
  const [addPermission, setAddPermission] = useState<MailboxPermission>('read');
  /** '' = the whole account; otherwise the selected folder id. */
  const [addFolderId, setAddFolderId] = useState('');

  const load = useCallback(async () => {
    const data = await fetchAccountAccess(mailbox.id);
    setItems(data?.items ?? null);
    setFolders(data?.folders ?? []);
    setScope(data?.scope ?? 'account');
    setLoadError(data === null);
  }, [mailbox.id]);

  useEffect(() => {
    setItems(null);
    setFolders([]);
    setNotice(null);
    void load();
  }, [load]);

  // Folder-level managers cannot grant account-wide access, so the selector
  // starts on their first manageable folder. A canonical folder that has never
  // been used has no row id yet: it is granted by key and created server-side.
  const folderChoices = folders.map(folder => ({
    value: folder.id ?? `key:${folder.key}`,
    label: folder.name,
    mailboxId: folder.id,
    folderKey: folder.id ? undefined : folder.key,
  }));
  const activeFolder = folderChoices.some(choice => choice.value === addFolderId)
    ? addFolderId
    : scope === 'account'
      ? ''
      : (folderChoices[0]?.value ?? '');
  const activeChoice = folderChoices.find(choice => choice.value === activeFolder) ?? null;
  const activeMailboxId = activeChoice?.mailboxId ?? null;
  const activeFolderKey = activeChoice?.folderKey;

  const grantedHere = new Set(
    (items ?? [])
      .filter(item =>
        activeFolder === '' ? item.mailboxId === null : item.mailboxId === activeMailboxId,
      )
      .map(item => item.userId),
  );
  // Only members/viewers can be granted: owner/admin already have implicit access.
  const candidates = accounts.filter(
    account =>
      account.id !== mailbox.id &&
      !account.disabled &&
      (account.role === 'member' || account.role === 'viewer') &&
      !grantedHere.has(account.id),
  );
  const selectedUserId = candidates.some(account => account.id === addUserId)
    ? addUserId
    : (candidates[0]?.id ?? '');

  function folderLabel(item: ApiAccountAccess): string {
    return item.mailboxId ? (item.folderName ?? item.folder ?? 'Folder') : 'All folders';
  }

  async function updatePermission(item: ApiAccountAccess, permission: MailboxPermission): Promise<void> {
    if (busy || permission === item.permission) return;
    setBusy(true);
    setNotice(null);
    const result = await grantAccountAccess(mailbox.id, item.userId, permission, item.mailboxId);
    setBusy(false);
    if (!result.ok) {
      setNotice(result.message);
      return;
    }
    setNotice(`${item.email} is now ${permission} on ${folderLabel(item)}.`);
    await load();
  }

  async function revoke(item: ApiAccountAccess): Promise<void> {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    const result = await revokeAccessGrant(mailbox.id, item.id);
    setBusy(false);
    if (!result.ok) {
      setNotice(result.message);
      return;
    }
    setNotice(`${item.email} removed from ${folderLabel(item)}.`);
    await load();
  }

  async function add(): Promise<void> {
    if (busy || selectedUserId.length === 0) return;
    if (scope === 'folders' && activeFolder.length === 0) return;
    setBusy(true);
    setNotice(null);
    const result = await grantAccountAccess(
      mailbox.id,
      selectedUserId,
      addPermission,
      activeMailboxId,
      activeFolderKey,
    );
    setBusy(false);
    if (!result.ok) {
      setNotice(result.message);
      return;
    }
    setAddUserId('');
    setNotice(
      `${result.data.item.email} granted ${addPermission} on ${
        result.data.item.mailboxId ? (result.data.item.folderName ?? result.data.item.folder) : 'all folders'
      }.`,
    );
    await load();
  }

  return (
    <div style={{marginTop: 16, borderTop: '1px solid var(--line)', paddingTop: 12}}>
      <div style={{display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8}}>
        <span style={{fontSize: 10, letterSpacing: '.1em', textTransform: 'uppercase', color: 'var(--ink3)', fontWeight: 700}}>
          Access
        </span>
        <span className="badge">{items?.length ?? 0}</span>
        <div style={{flex: 1}} />
        <span style={{fontSize: 10, color: 'var(--ink3)'}}>
          {scope === 'folders' ? 'folder manager' : 'shared mailbox'}
        </span>
      </div>

      {items === null && !loadError ? (
        <div style={{fontSize: 11, color: 'var(--ink3)'}}>Loading access…</div>
      ) : null}
      {loadError ? (
        <div style={{fontSize: 11, color: 'var(--error)'}}>Could not load sharing grants.</div>
      ) : null}
      {items !== null && items.length === 0 ? (
        <div style={{fontSize: 11, color: 'var(--ink3)', lineHeight: 1.5}}>
          Not shared with anyone yet — only owner/admins can open this mailbox.
        </div>
      ) : null}

      {(items ?? []).map(item => (
        <div
          key={item.id}
          style={{display: 'flex', alignItems: 'center', gap: 6, padding: '5px 0', borderBottom: '1px solid var(--line2)'}}>
          <span style={{flex: 1, minWidth: 0}}>
            <span
              style={{display: 'block', fontSize: 11.5, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'}}>
              {item.email}
            </span>
            <span style={{display: 'flex', alignItems: 'center', gap: 4, fontSize: 10, color: 'var(--ink3)'}}>
              <span className={`badge${item.mailboxId ? ' info' : ''}`} style={{fontSize: 9, padding: '0 5px'}}>
                {folderLabel(item)}
              </span>
              <span>{item.role}</span>
            </span>
          </span>
          <select
            aria-label={`Permission for ${item.email}`}
            value={item.permission}
            disabled={busy}
            onChange={event => void updatePermission(item, event.target.value as MailboxPermission)}
            style={{...FIELD_SM, width: 108, flex: '0 0 108px'}}>
            {PERMISSION_OPTIONS.map(option => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <button
            className="btn ghost sm"
            title={`Remove ${item.email} from ${folderLabel(item)}`}
            style={{height: 24, padding: '0 6px', fontSize: 11}}
            disabled={busy}
            onClick={() => void revoke(item)}>
            <X size={13} strokeWidth={1.7} aria-hidden />
          </button>
        </div>
      ))}

      <div style={{display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8}}>
        <select
          aria-label="User to grant"
          value={selectedUserId}
          disabled={busy || candidates.length === 0}
          onChange={event => setAddUserId(event.target.value)}
          style={{...FIELD_SM, flex: '1 1 120px', minWidth: 0}}>
          {candidates.length === 0 ? (
            <option value="">No users to add</option>
          ) : (
            candidates.map(account => (
              <option key={account.id} value={account.id}>
                {account.address}
              </option>
            ))
          )}
        </select>
        <select
          aria-label="Folder to grant"
          value={activeFolder}
          disabled={busy || folderChoices.length === 0}
          onChange={event => setAddFolderId(event.target.value)}
          style={{...FIELD_SM, flex: '0 0 118px'}}
          title="All folders = account-wide grant">
          {scope === 'account' ? <option value="">All folders</option> : null}
          {folderChoices.map(choice => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Permission to grant"
          value={addPermission}
          disabled={busy || candidates.length === 0}
          onChange={event => setAddPermission(event.target.value as MailboxPermission)}
          style={{...FIELD_SM, flex: '0 0 92px'}}>
          {PERMISSION_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <button
          className="btn primary sm"
          style={{height: 26, padding: '0 9px', fontSize: 11}}
          disabled={busy || candidates.length === 0 || selectedUserId.length === 0}
          onClick={() => void add()}>
          Add
        </button>
      </div>

      {notice ? (
        <div style={{marginTop: 6, fontSize: 10.5, color: 'var(--ink3)', lineHeight: 1.4}}>{notice}</div>
      ) : null}
      <div style={{marginTop: 6, fontSize: 10.5, color: 'var(--ink3)', lineHeight: 1.5}}>
        read = browse only · read + write = flags/move/send · manage = also this list. A folder grant
        only exposes that folder; “All folders” covers the whole mailbox.
      </div>
    </div>
  );
}

function SendingBlock() {
  const [config, setConfig] = useState<SendConfig | null>(null);
  const [status, setStatus] = useState<SendStatus | null>(null);
  const [provider, setProvider] = useState<SendProvider>('local');
  const [apiKey, setApiKey] = useState('');
  const [smtpUrl, setSmtpUrl] = useState('');
  const [fromAddress, setFromAddress] = useState('');
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState<null | 'save' | 'verify' | 'dns' | 'test'>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [verified, setVerified] = useState<VerifySummary | null>(null);
  const [dns, setDns] = useState<DnsSetupResult | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  function applyConfig(next: SendConfig): void {
    setConfig(next);
    setProvider(next.provider);
    setFromAddress(next.from_address);
    setDomain(next.domain);
    setApiKey('');
    setSmtpUrl('');
  }

  async function refresh(): Promise<void> {
    const [configResult, statusResult] = await Promise.all([getSendConfig(), getSendStatus()]);
    if (configResult.ok) applyConfig(configResult.data);
    else setNotice({tone: 'warn', text: configResult.message});
    setStatus(statusResult);
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [configResult, statusResult] = await Promise.all([getSendConfig(), getSendStatus()]);
      if (cancelled) return;
      if (configResult.ok) applyConfig(configResult.data);
      else setNotice({tone: 'warn', text: `Sending settings unavailable: ${configResult.message}`});
      setStatus(statusResult);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function save(): Promise<void> {
    setBusy('save');
    setNotice(null);
    const result = await putSendConfig({
      provider,
      ...(apiKey.trim().length > 0 ? {resend_api_key: apiKey.trim()} : {}),
      ...(smtpUrl.trim().length > 0 ? {smtp_url: smtpUrl.trim()} : {}),
      from_address: fromAddress.trim(),
      // A bare hostname (e.g. "localhost") is not a DNS domain; let the server
      // keep deriving it from the from address instead of rejecting the save.
      ...(domain.trim().length === 0 || domain.trim().includes('.') ? {domain: domain.trim()} : {}),
    });
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    applyConfig(result.data);
    setNotice({tone: 'ok', text: 'Sending settings saved.'});
    await refresh();
  }

  async function verify(): Promise<void> {
    setBusy('verify');
    setNotice(null);
    const result = await verifySend();
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setVerified(result.data);
    setNotice({tone: result.data.verified ? 'ok' : 'warn', text: result.data.message});
    await refresh();
  }

  async function createDns(): Promise<void> {
    setBusy('dns');
    setNotice(null);
    const result = await createSendDns();
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setDns(result.data);
    setNotice({
      tone: result.data.warning || result.data.conflicts.length > 0 ? 'warn' : 'ok',
      text: result.data.warning ?? result.data.detail,
    });
    await refresh();
  }

  async function testSend(): Promise<void> {
    setBusy('test');
    setNotice(null);
    const result = await sendTestEmail();
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setNotice({
      tone: 'ok',
      text: `Test sent via ${result.data.provider} to ${result.data.to} (provider id ${result.data.id.slice(0, 8)}…).`,
    });
    await refresh();
  }

  async function removeKey(): Promise<void> {
    setBusy('save');
    setNotice(null);
    const result = await putSendConfig({clear_resend_api_key: true});
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    applyConfig(result.data);
    setNotice({tone: 'ok', text: 'Resend API key removed.'});
    await refresh();
  }

  async function copy(text: string, key: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied(current => (current === key ? null : current)), 1400);
    } catch {
      setNotice({tone: 'warn', text: 'Clipboard is not available in this browser — copy the value manually.'});
    }
  }

  const showKeyField = provider === 'resend' || config?.resend_api_key_set === true;
  const noticeError = notice?.tone === 'error';
  const records = dns?.records ?? [];
  const conflictKeys = new Set((dns?.conflicts ?? []).map(conflict => recordKey(conflict.record)));
  const createdKeys = new Set((dns?.created ?? []).map(recordKey));
  const skippedKeys = new Set((dns?.skipped ?? []).map(recordKey));

  const disabled = busy !== null;

  return (
    <section style={{padding: '0 26px 26px'}}>
      <div style={{display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10}}>
        <h1 style={{fontSize: 16, margin: 0, letterSpacing: '-.02em'}}>Sending</h1>
        {status ? (
          <span className={`badge ${status.configured ? 'ok' : 'warn'}`}>
            {status.configured ? 'configured' : 'unconfigured'}
          </span>
        ) : null}
        {status?.verified ? <span className="badge ok">domain verified</span> : null}
        <div className="spacer" />
        <span style={{fontSize: 11.5, color: 'var(--ink3)'}}>{status?.detail ?? 'loading…'}</span>
      </div>

      <div style={{border: '1px solid var(--line)', borderRadius: 12, background: 'var(--surface)', overflow: 'hidden'}}>
        <div style={{display: 'flex', flexWrap: 'wrap', alignItems: 'stretch'}}>
          <div style={{flex: '0 0 340px', width: 340, maxWidth: '100%', padding: 14, borderRight: '1px solid var(--line2)'}}>
            <div style={ROW}>
              <label style={LABEL} htmlFor="send-provider">Provider</label>
              <select
                id="send-provider"
                value={provider}
                disabled={disabled}
                onChange={event => setProvider(event.target.value as SendProvider)}
                style={FIELD}>
                <option value="local">local (dev only)</option>
                <option value="resend">resend</option>
                <option value="smtp">smtp relay</option>
              </select>
            </div>

            <div style={ROW}>
              <label style={LABEL} htmlFor="send-from">From address</label>
              <input
                id="send-from"
                value={fromAddress}
                disabled={disabled}
                placeholder="you@example.com"
                onChange={event => setFromAddress(event.target.value)}
                style={FIELD}
              />
            </div>

            {showKeyField ? (
              <div style={ROW}>
                <label style={LABEL} htmlFor="send-key">Resend API key</label>
                <input
                  id="send-key"
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  disabled={disabled}
                  placeholder={
                    provider === 'resend'
                      ? config?.resend_api_key_set
                        ? `Saved ${config.resend_api_key} — leave blank to keep`
                        : 're_...'
                      : config?.resend_api_key_set
                        ? `Saved ${config.resend_api_key}`
                        : 're_...'
                  }
                  onChange={event => setApiKey(event.target.value)}
                  style={FIELD}
                />
                {config?.resend_api_key_set ? (
                  <button
                    className="btn ghost sm"
                    style={{padding: 0, height: 22, marginTop: 4, fontSize: 11, color: 'var(--ink3)'}}
                    disabled={disabled}
                    onClick={() => void removeKey()}>
                    Remove stored key
                  </button>
                ) : null}
                <div style={{fontSize: 11, color: 'var(--ink3)', marginTop: 4, lineHeight: 1.5}}>
                  A <b>send-only</b> key can send mail; <b>Verify</b> and <b>Create DNS records</b> need a key with
                  domain access (create one in Resend → API Keys).
                </div>
              </div>
            ) : null}

            {provider === 'smtp' ? (
              <div style={ROW}>
                <label style={LABEL} htmlFor="send-smtp">SMTP relay URL</label>
                <input
                  id="send-smtp"
                  type="password"
                  autoComplete="off"
                  value={smtpUrl}
                  disabled={disabled}
                  placeholder={
                    config?.smtp_url_set ? `Saved ${config.smtp_url} — leave blank to keep` : 'smtps://user:pass@smtp.example.com:465'
                  }
                  onChange={event => setSmtpUrl(event.target.value)}
                  style={FIELD}
                />
              </div>
            ) : null}

            {provider === 'resend' ? (
              <div style={ROW}>
                <label style={LABEL} htmlFor="send-domain">Domain</label>
                <input
                  id="send-domain"
                  value={domain}
                  disabled={disabled}
                  placeholder="example.com"
                  onChange={event => setDomain(event.target.value)}
                  style={FIELD}
                />
              </div>
            ) : null}

            <div style={{display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 12}}>
              <button className="btn primary sm" disabled={disabled} onClick={() => void save()}>
                {busy === 'save' ? 'Saving…' : 'Save'}
              </button>
              <button
                className="btn secondary sm"
                disabled={disabled}
                onClick={() => void verify()}
                title="Ask Resend for the domain status">
                {busy === 'verify' ? 'Verifying…' : 'Verify'}
              </button>
              <button
                className="btn secondary sm"
                disabled={disabled}
                onClick={() => void createDns()}
                title="Fetch the DNS records Resend wants and create them in Cloudflare">
                {busy === 'dns' ? 'Creating…' : 'Create DNS records'}
              </button>
              <button className="btn ghost sm" disabled={disabled} onClick={() => void testSend()}>
                {busy === 'test' ? 'Sending…' : 'Send test'}
              </button>
            </div>

            <div style={{marginTop: 10, fontSize: 11.5, color: 'var(--ink3)', lineHeight: 1.5}}>
              <div>
                Provider source: <b style={{color: 'var(--ink2)'}}>{config?.provider_source ?? '—'}</b>
                {config ? ` · from ${config.from_source}` : ''}
              </div>
              <div>
                Verified: <b style={{color: 'var(--ink2)'}}>{status?.verified ? `yes (${timeLabel(status.verified_at)})` : 'no'}</b>
              </div>
              <div style={{marginTop: 4}}>
                The API key is stored on the server and only ever returned masked (last 4).
              </div>
            </div>

            {verified ? (
              <div style={{marginTop: 12}}>
                <div style={{...LABEL, display: 'flex', alignItems: 'center', gap: 8}}>
                  Resend domains
                  <a
                    href="https://resend.com/domains"
                    target="_blank"
                    rel="noreferrer"
                    style={{fontSize: 11, color: 'var(--ink2)', textTransform: 'none', letterSpacing: 0, fontWeight: 500}}>
                    Open Resend ↗
                  </a>
                </div>
                {verified.domains.length === 0 ? (
                  <div style={{fontSize: 12, color: 'var(--ink3)'}}>No domains on this Resend account yet.</div>
                ) : (
                  verified.domains.map(item => {
                    const badge = statusBadge(item.status);
                    return (
                      <div key={item.id} className="rowline" style={{padding: '5px 0'}}>
                        <a
                          href={`https://resend.com/domains/${encodeURIComponent(item.id)}`}
                          target="_blank"
                          rel="noreferrer"
                          style={{fontSize: 12, color: 'var(--ink)'}}>
                          {item.name}
                        </a>
                        <span className={`badge ${badge.className}`}>{badge.label}</span>
                      </div>
                    );
                  })
                )}
              </div>
            ) : null}
          </div>

          <div style={{flex: '1 1 460px', minWidth: 0}}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '11px 14px',
                borderBottom: '1px solid var(--line)',
                background: '#FAFAFB',
              }}>
              <span style={{fontSize: 10, letterSpacing: '.1em', textTransform: 'uppercase', color: 'var(--ink3)', fontWeight: 700}}>
                DNS records{dns ? ` · ${dns.domain}` : ''}
              </span>
              <a
                href="https://resend.com/domains"
                target="_blank"
                rel="noreferrer"
                style={{fontSize: 11, color: 'var(--ink2)'}}>
                Open Resend ↗
              </a>
              <div className="spacer" />
              {dns ? (
                <span className={`badge ${dns.mode === 'cloudflare' ? 'ok' : 'warn'}`}>
                  {dns.mode === 'cloudflare' ? 'cloudflare' : 'manual'}
                </span>
              ) : null}
            </div>

            {dns ? (
              <div style={{padding: '9px 14px', borderBottom: '1px solid var(--line2)', fontSize: 11.5, color: 'var(--ink3)', lineHeight: 1.5}}>
                {dns.detail}
                {dns.warning ? <div style={{color: 'var(--error)', marginTop: 4}}>{dns.warning}</div> : null}
                {dns.mode === 'manual' && dns.instructions.length > 0 ? (
                  <ol style={{margin: '6px 0 0', paddingLeft: 16}}>
                    {dns.instructions.map(line => (
                      <li key={line} style={{marginBottom: 2}}>{line}</li>
                    ))}
                  </ol>
                ) : null}
              </div>
            ) : null}

            {records.length === 0 ? (
              <div style={{padding: 18, fontSize: 12, color: 'var(--ink3)', lineHeight: 1.6}}>
                {provider === 'resend'
                  ? 'Save a Resend API key, then click “Create DNS records” to fetch the SPF, DKIM and DMARC records for this domain.'
                  : 'DNS records are a Resend feature. Switch the provider to resend to set up domain authentication.'}
              </div>
            ) : (
              <>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: RECORD_GRID,
                    gap: 10,
                    padding: '8px 14px',
                    borderBottom: '1px solid var(--line)',
                    background: '#FAFAFB',
                    fontSize: 10,
                    letterSpacing: '.1em',
                    textTransform: 'uppercase',
                    color: 'var(--ink3)',
                    fontWeight: 700,
                  }}>
                  <span>Purpose</span>
                  <span>Type</span>
                  <span>Name</span>
                  <span>Value</span>
                  <span>TTL</span>
                  <span />
                </div>
                {records.map(record => {
                  const key = recordKey(record);
                  const conflict = conflictKeys.has(key);
                  return (
                    <div
                      key={key}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: RECORD_GRID,
                        gap: 10,
                        padding: '9px 14px',
                        borderBottom: '1px solid var(--line2)',
                        alignItems: 'center',
                        fontSize: 11.5,
                      }}>
                      <span style={{display: 'flex', flexDirection: 'column', gap: 3, alignItems: 'flex-start'}}>
                        <span className="badge" style={{fontSize: 9.5}}>
                          {record.purpose}
                        </span>
                        {conflict ? (
                          <span className="badge warn" style={{fontSize: 9.5}}>conflict</span>
                        ) : createdKeys.has(key) ? (
                          <span className="badge ok" style={{fontSize: 9.5}}>created</span>
                        ) : skippedKeys.has(key) ? (
                          <span className="badge" style={{fontSize: 9.5}}>present</span>
                        ) : null}
                      </span>
                      <span style={{fontWeight: 650}}>
                        {record.type}
                        {record.type === 'MX' && typeof record.priority === 'number' ? (
                          <span style={{color: 'var(--ink3)', fontWeight: 500}}> {record.priority}</span>
                        ) : null}
                      </span>
                      <span style={MONO}>{record.name}</span>
                      <span style={MONO}>{record.value}</span>
                      <span style={{color: 'var(--ink3)'}}>{record.ttl === 1 ? 'auto' : record.ttl}</span>
                      <span style={{textAlign: 'right'}}>
                        <button
                          className="btn ghost sm"
                          style={{height: 24, padding: '0 7px', fontSize: 11}}
                          onClick={() => void copy(record.value, key)}>
                          {copied === key ? (
                            <>
                              <Check size={13} strokeWidth={1.7} aria-hidden />
                              Copied
                            </>
                          ) : (
                            <>
                              <Copy size={13} strokeWidth={1.7} aria-hidden />
                              Copy
                            </>
                          )}
                        </button>
                      </span>
                      {conflict ? (
                        <span style={{gridColumn: '1 / -1', fontSize: 10.5, color: 'var(--error)'}}>
                          Left unchanged — existing content:{' '}
                          {(dns?.conflicts.find(item => recordKey(item.record) === key)?.existing ?? [])
                            .map(item => item.content)
                            .join(' / ')}
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </>
            )}
          </div>
        </div>
      </div>

      {notice ? (
        <div style={{display: 'flex', alignItems: 'center', gap: 8, marginTop: 10}}>
          <span
            className={`badge ${notice.tone === 'ok' ? 'ok' : 'warn'}`}
            style={noticeError ? {background: '#FDECEC', color: 'var(--error)'} : undefined}>
            {notice.tone === 'ok' ? 'ok' : notice.tone === 'warn' ? 'attention' : 'error'}
          </span>
          <span style={{fontSize: 12, color: 'var(--ink2)'}}>{notice.text}</span>
        </div>
      ) : null}
    </section>
  );
}

type MailboxFilter = 'all' | 'personal' | 'shared' | 'disabled';

const MAILBOX_FILTERS: ReadonlyArray<{key: MailboxFilter; label: string}> = [
  {key: 'all', label: 'All'},
  {key: 'personal', label: 'Personal'},
  {key: 'shared', label: 'Shared'},
  {key: 'disabled', label: 'Disabled'},
];

const MAILBOX_COLORS = ['#E9EEF7', '#EFEAE3', '#E7F0E9', '#F1E9EF'];

function mailboxInitials(mailbox: ApiMailbox): string {
  const source = mailbox.name || mailbox.localPart;
  return (
    source
      .split(/[\s._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(part => part[0]?.toUpperCase() ?? '')
      .join('') || '?'
  );
}

function mailboxColor(mailbox: ApiMailbox): string {
  let hash = 0;
  for (let i = 0; i < mailbox.address.length; i += 1) hash = (hash * 31 + mailbox.address.charCodeAt(i)) % 9973;
  return MAILBOX_COLORS[hash % MAILBOX_COLORS.length] ?? '#E9EEF7';
}

function mailboxDate(value: number): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('ro-RO', {day: 'numeric', month: 'short', year: 'numeric'});
}

function matchesFilter(mailbox: ApiMailbox, filter: MailboxFilter): boolean {
  switch (filter) {
    case 'personal':
      return mailbox.roleType === 'personal' && !mailbox.disabled;
    case 'shared':
      return mailbox.roleType === 'shared' && !mailbox.disabled;
    case 'disabled':
      return mailbox.disabled;
    default:
      return true;
  }
}

/**
 * Mailboxes admin: real addresses from the store (GET /api/admin/mailboxes),
 * create + disable + soft delete. No demo rows and no local-only state: every
 * mutation is a server call followed by a refetch.
 */
export function AdminScreen() {
  const [mailboxes, setMailboxes] = useState<ApiMailbox[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<MailboxFilter>('all');
  const [busy, setBusy] = useState<null | 'create' | 'disable' | 'delete' | 'invite' | 'reset'>(null);
  const [accountLink, setAccountLink] = useState<{kind: 'invite' | 'reset'; url: string; email: string} | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [localPart, setLocalPart] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [mailDomain, setMailDomain] = useState('');
  const [roleType, setRoleType] = useState<MailboxRoleType>('personal');
  const [createError, setCreateError] = useState<string | null>(null);

  async function reload(): Promise<void> {
    const data = await fetchMailboxes();
    if (data === null) {
      setLoadError('Could not load mailboxes from the API.');
      return;
    }
    setLoadError(null);
    setMailboxes(data);
    setSelectedId(current => (current && data.some(item => item.id === current) ? current : (data[0]?.id ?? null)));
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const data = await fetchMailboxes();
      if (cancelled) return;
      if (data === null) {
        setLoadError('Could not load mailboxes from the API.');
        return;
      }
      setMailboxes(data);
      setSelectedId(data[0]?.id ?? null);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const all = mailboxes ?? [];
  const visible = all.filter(mailbox => matchesFilter(mailbox, filter));
  const selected =
    all.find(mailbox => mailbox.id === selectedId) ?? visible[0] ?? null;

  function openCreate(): void {
    setCreateError(null);
    setLocalPart('');
    setDisplayName('');
    setMailDomain('');
    setRoleType('personal');
    setCreateOpen(true);
  }

  async function create(): Promise<void> {
    if (busy || localPart.trim().length === 0) return;
    setBusy('create');
    setCreateError(null);
    const result = await createMailbox({
      localPart: localPart.trim(),
      ...(displayName.trim().length > 0 ? {name: displayName.trim()} : {}),
      ...(mailDomain.trim().length > 0 ? {domain: mailDomain.trim()} : {}),
      roleType,
    });
    setBusy(null);
    if (!result.ok) {
      setCreateError(result.message);
      return;
    }
    setNotice({tone: 'ok', text: `Mailbox ${result.data.item.address} created.`});
    setCreateOpen(false);
    setSelectedId(result.data.item.id);
    await reload();
  }

  async function toggleDisabled(mailbox: ApiMailbox): Promise<void> {
    if (busy) return;
    setBusy('disable');
    setNotice(null);
    const result = await setMailboxDisabled(mailbox.id, !mailbox.disabled);
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setNotice({
      tone: 'ok',
      text: `${result.data.item.address} ${result.data.item.disabled ? 'disabled' : 'enabled'}.`,
    });
    await reload();
  }

  async function softDelete(mailbox: ApiMailbox): Promise<void> {
    if (busy) return;
    setBusy('delete');
    setNotice(null);
    const result = await deleteMailbox(mailbox.id);
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setNotice({
      tone: 'warn',
      text: `${result.data.item.address} soft-deleted: disabled, all messages kept.`,
    });
    await reload();
  }

  const noticeError = notice?.tone === 'error';

  return (
    <div className="admin">
      <div className="adminhead">
        <h1>Mailboxes</h1>
        <span className="count">{all.length}</span>
        <div className="spacer" />
        <button className="btn secondary sm" onClick={() => void reload()}>
          <RotateCw size={14} strokeWidth={1.7} aria-hidden />
          Refresh
        </button>
        <button className="btn primary sm" onClick={openCreate}>
          <Plus size={14} strokeWidth={1.7} aria-hidden />
          New mailbox
        </button>
      </div>

      <div className="chips">
        {MAILBOX_FILTERS.map(item => (
          <span
            key={item.key}
            className={`chip${filter === item.key ? ' on' : ''}`}
            onClick={() => setFilter(item.key)}>
            {item.label}
          </span>
        ))}
      </div>

      <div className="roster">
        <div className="mtable mailboxes">
          <div className="mhead">
            <span>Address</span>
            <span>Owner</span>
            <span>Type</span>
            <span>Messages</span>
            <span>Status</span>
            <span />
          </div>

          {mailboxes === null && loadError === null ? (
            <div className="mrow2" style={{cursor: 'default'}}>
              <span style={{fontSize: 12, color: 'var(--ink3)'}}>Loading mailboxes…</span>
            </div>
          ) : null}

          {loadError ? (
            <div className="mrow2" style={{cursor: 'default'}}>
              <span style={{fontSize: 12, color: 'var(--error)'}}>{loadError}</span>
            </div>
          ) : null}

          {mailboxes !== null && visible.length === 0 && !loadError ? (
            <div className="mrow2" style={{cursor: 'default'}}>
              <span style={{fontSize: 12, color: 'var(--ink3)'}}>
                {all.length === 0 ? 'No mailboxes yet — create the first one.' : 'No mailboxes match this filter.'}
              </span>
            </div>
          ) : null}

          {visible.map(mailbox => (
            <div
              key={mailbox.id}
              className={`mrow2${mailbox.id === selected?.id ? ' sel' : ''}`}
              onClick={() => setSelectedId(mailbox.id)}>
              <div className="mcell">
                <div className="av" style={{background: mailboxColor(mailbox), width: 30, height: 30, borderRadius: 9}}>
                  {mailboxInitials(mailbox)}
                </div>
                <div style={{minWidth: 0}}>
                  <div className="nm2">{mailbox.address}</div>
                </div>
              </div>
              <span className="ow2" style={{marginTop: 0}}>{mailbox.name}</span>
              <span className={`badge${mailbox.roleType === 'shared' ? ' info' : ''}`}>{mailbox.roleType}</span>
              <span style={{fontSize: 12, color: 'var(--ink2)'}}>
                {mailbox.counts.messages}
                {mailbox.counts.unread > 0 ? (
                  <span style={{color: 'var(--ink3)'}}> · {mailbox.counts.unread} unread</span>
                ) : null}
              </span>
              <span className={`badge ${mailbox.disabled ? 'warn' : 'ok'}`}>
                {mailbox.disabled ? 'disabled' : 'active'}
              </span>
              <button
                className="iconbtn"
                title="Open details"
                onClick={event => {
                  event.stopPropagation();
                  setSelectedId(mailbox.id);
                }}>
                <MoreHorizontal size={15} strokeWidth={1.7} aria-hidden />
              </button>
            </div>
          ))}
        </div>

        <aside className="drawer">
          {selected ? (
            <>
              <div className="av" style={{borderRadius: 10, background: mailboxColor(selected)}}>
                {mailboxInitials(selected)}
              </div>
              <h3 style={{marginTop: 8}}>{selected.address}</h3>
              <div style={{fontSize: 11.5, color: 'var(--ink3)'}}>{selected.name}</div>
              <div style={{display: 'flex', gap: 6, margin: '10px 0'}}>
                <span className={`badge ${selected.disabled ? 'warn' : 'ok'}`}>
                  {selected.disabled ? 'disabled' : 'active'}
                </span>
                <span className={`badge${selected.roleType === 'shared' ? ' info' : ''}`}>{selected.roleType}</span>
                <span className="badge">{selected.role}</span>
              </div>
              <div className="rowline"><span>Messages</span><span>{selected.counts.messages}</span></div>
              <div className="rowline"><span>Unread</span><span>{selected.counts.unread}</span></div>
              <div className="rowline"><span>Role type</span><span>{selected.roleType}</span></div>
              <div className="rowline"><span>Created</span><span>{mailboxDate(selected.createdAt)}</span></div>
              <div style={{display: 'flex', gap: 8, marginTop: 14}}>
                <button
                  className="btn secondary sm"
                  style={{flex: 1, justifyContent: 'center'}}
                  disabled={busy !== null}
                  onClick={() => void toggleDisabled(selected)}>
                  {selected.disabled ? (
                    <CheckCircle2 size={14} strokeWidth={1.7} aria-hidden />
                  ) : (
                    <Ban size={14} strokeWidth={1.7} aria-hidden />
                  )}
                  {busy === 'disable' ? 'Saving…' : selected.disabled ? 'Enable' : 'Disable'}
                </button>
                <button
                  className="btn sm"
                  style={{flex: 1, justifyContent: 'center', background: '#C9303A', color: '#fff'}}
                  disabled={busy !== null || selected.disabled}
                  onClick={() => void softDelete(selected)}>
                  <Trash2 size={14} strokeWidth={1.7} aria-hidden />
                  {busy === 'delete' ? 'Deleting…' : 'Delete'}
                </button>
              </div>
              <div style={{fontSize: 10.5, color: 'var(--ink3)', marginTop: 8, lineHeight: 1.5}}>
                Delete is soft: the address is disabled and every message stays in the store.
              </div>
              <div style={{display: 'flex', gap: 8, marginTop: 10}}>
                <button
                  className="btn secondary sm"
                  style={{flex: 1, justifyContent: 'center'}}
                  disabled={busy !== null}
                  onClick={async () => {
                    setBusy('invite');
                    const result = await inviteAccount(selected.id);
                    setBusy(null);
                    if (result) setAccountLink({kind: 'invite', url: result.inviteUrl ?? '', email: result.email});
                  }}>
                  <UserPlus size={14} strokeWidth={1.7} aria-hidden />
                  {busy === 'invite' ? 'Creating…' : 'Invite'}
                </button>
                <button
                  className="btn secondary sm"
                  style={{flex: 1, justifyContent: 'center'}}
                  disabled={busy !== null}
                  onClick={async () => {
                    setBusy('reset');
                    const result = await resetAccountPassword(selected.id);
                    setBusy(null);
                    if (result) setAccountLink({kind: 'reset', url: result.resetUrl ?? '', email: result.email});
                  }}>
                  <KeyRound size={14} strokeWidth={1.7} aria-hidden />
                  {busy === 'reset' ? 'Creating…' : 'Reset password'}
                </button>
              </div>
              {accountLink ? (
                <div style={{marginTop: 10, border: '1px solid var(--line)', borderRadius: 8, padding: 8, fontSize: 11, lineHeight: 1.5, wordBreak: 'break-all'}}>
                  <b>{accountLink.kind === 'invite' ? 'Invite' : 'Reset'} link for {accountLink.email}</b>
                  <div style={{marginTop: 4}}>{accountLink.url || 'link unavailable'}</div>
                  <div style={{display: 'flex', gap: 6, marginTop: 6}}>
                    <button className="btn secondary sm" onClick={() => navigator.clipboard?.writeText(accountLink.url)}>
                      <Copy size={13} strokeWidth={1.7} aria-hidden />
                      Copy
                    </button>
                    <button className="btn ghost sm" onClick={() => setAccountLink(null)}>Dismiss</button>
                  </div>
                  <div style={{color: 'var(--ink3)', marginTop: 4}}>Valid 24h, single use. No email is sent — share it yourself.</div>
                </div>
              ) : null}
              {selected.roleType === 'shared' ? (
                <AccessBlock key={selected.id} mailbox={selected} accounts={all} />
              ) : null}
            </>
          ) : (
            <div style={{fontSize: 12, color: 'var(--ink3)'}}>
              {loadError ? 'Mailboxes unavailable.' : 'Select a mailbox to manage it.'}
            </div>
          )}
        </aside>
      </div>

      {notice ? (
        <div style={{display: 'flex', alignItems: 'center', gap: 8, margin: '0 26px 12px'}}>
          <span
            className={`badge ${notice.tone === 'ok' ? 'ok' : 'warn'}`}
            style={noticeError ? {background: '#FDECEC', color: 'var(--error)'} : undefined}>
            {notice.tone === 'ok' ? 'ok' : notice.tone === 'warn' ? 'attention' : 'error'}
          </span>
          <span style={{fontSize: 12, color: 'var(--ink2)'}}>{notice.text}</span>
        </div>
      ) : null}

      {createOpen ? (
        <div
          className="overlay on"
          onClick={event => {
            if (event.target === event.currentTarget && busy === null) setCreateOpen(false);
          }}>
          <div className="composer">
            <div className="ch">
              <span>New mailbox</span>
              <button
                style={{color: '#B9B9C0', display: 'inline-flex'}}
                onClick={() => setCreateOpen(false)}>
                <X size={16} strokeWidth={1.7} aria-hidden />
              </button>
            </div>
            <div className="cb">
              <div className="f-row">
                Local part
                <input
                  autoFocus
                  value={localPart}
                  placeholder="support"
                  onChange={event => setLocalPart(event.target.value)}
                />
              </div>
              <div className="f-row">
                Name
                <input
                  value={displayName}
                  placeholder="Support team"
                  onChange={event => setDisplayName(event.target.value)}
                />
              </div>
              <div className="f-row">
                Domain
                <input
                  value={mailDomain}
                  placeholder="leave empty for the primary domain, or e.g. other.com"
                  onChange={event => setMailDomain(event.target.value)}
                />
              </div>
              <div className="f-row">
                Type
                <select
                  value={roleType}
                  onChange={event => setRoleType(event.target.value as MailboxRoleType)}
                  style={{border: 0, outline: 'none', background: 'none', fontSize: 12.5, color: 'var(--ink)'}}>
                  <option value="personal">personal</option>
                  <option value="shared">shared</option>
                </select>
              </div>
              <div style={{fontSize: 11, color: 'var(--ink3)'}}>
                Empty = the seeded account&apos;s (primary) domain. For another domain, add it first in
                Domains; inbound routing works as soon as its MX record points here.
              </div>
              {createError ? (
                <div style={{fontSize: 12, color: 'var(--error)'}}>{createError}</div>
              ) : null}
            </div>
            <div className="cf">
              <button
                className="btn primary sm"
                disabled={busy !== null || localPart.trim().length === 0}
                onClick={() => void create()}>
                {busy === 'create' ? 'Creating…' : 'Create mailbox'}
              </button>
              <div className="spacer" />
              <button className="btn secondary sm" onClick={() => setCreateOpen(false)}>Cancel</button>
            </div>
          </div>
        </div>
      ) : null}

      <SendingBlock />
      <AppPasswordsBlock />
      <AliasesBlock mailboxes={all} />
    </div>
  );
}
