import {useCallback, useEffect, useRef, useState, type CSSProperties} from 'react';
import {
  ChevronRight,
  Copy,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  Tag,
  Trash2,
} from 'lucide-react';
import {
  createForm,
  deleteForm,
  fetchForms,
  fetchRecipients,
  fetchSubmission,
  fetchSubmissions,
  rotateFormToken,
  sendSubmissionReply,
  setSubmissionRead,
  tagExistingNotifications,
  updateForm,
  type FormItem,
  type RecipientSuggestion,
  type RecipientsResponse,
  type SubmissionDetail,
  type SubmissionListItem,
} from '../forms-api';

/**
 * Admin → Forms: manage public form endpoints, read stored submissions and
 * reply to visitors by email.
 *
 * Two tabs:
 *   Forms        list + editor (name, recipient, allowed origins, redirect,
 *                email field, inbox category, active/store toggles), custom
 *                token on create, endpoint + copy-ready embed snippet, rotate
 *                token, "Tag existing notifications", delete.
 *   Submissions  newest-first list (filter by form, unread dot, replied badge);
 *                selecting a row marks it read and opens the detail panel:
 *                field table, metadata, and a Reply box prefilled with
 *                `\n\n---\n` + the canonical quoted submission. Sending calls
 *                POST /api/admin/forms/submissions/:id/reply and refreshes the
 *                detail/list so the Replied state and Sent copy are reflected.
 *
 * Data comes from `client/forms-api.ts`; the design follows the existing admin
 * screens (flat `.mtable` rows + `.drawer` panel, `.chips` tabs, Lucide icons).
 */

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

const HINT: CSSProperties = {
  fontSize: 10.5,
  color: 'var(--ink3)',
  marginTop: 4,
  lineHeight: 1.5,
};

const TOGGLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  fontSize: 11.5,
  color: 'var(--ink2)',
  cursor: 'pointer',
};

const FIELD_GRID = 'minmax(0,1.4fr) minmax(0,1.1fr) 92px 64px 18px';
const SUB_GRID = '10px minmax(0,1.8fr) minmax(0,.75fr) 84px 70px';

type Tab = 'forms' | 'submissions';

interface Notice {
  tone: 'ok' | 'warn' | 'error';
  text: string;
}

/** `${location.origin}/api/forms/<token>` — what the public site posts to. */
function endpointFor(token: string): string {
  return `${window.location.origin}/api/forms/${encodeURIComponent(token)}`;
}

/** Copy-ready HTML that posts urlencoded to the endpoint with the honeypot. */
function embedSnippet(endpoint: string, emailField: string): string {
  const field = emailField.trim() || 'email';
  return [
    `<form action="${endpoint}" method="post">`,
    `  <label>Name <input name="name" type="text" required></label>`,
    `  <label>Email <input name="${field}" type="email" required></label>`,
    `  <label>Message <textarea name="message" rows="4" required></textarea></label>`,
    `  <!-- honeypot: real visitors leave this empty -->`,
    `  <input name="_gotcha" tabindex="-1" autocomplete="off"`,
    `         style="position:absolute;left:-9999px" aria-hidden="true">`,
    `  <button type="submit">Send</button>`,
    `</form>`,
  ].join('\n');
}

/** Mirrors the server's reply subject (`Re: <form name>`, never `Re: Re:`). */
function replySubjectPreview(formName: string): string {
  const trimmed = formName.trim() || 'Form submission';
  return /^re\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

/** The reply text above the quoted original (what the server requires non-empty). */
function bodyAboveQuote(value: string, quote: string): string {
  const trimmed = value.replace(/\r\n?/g, '\n').trim();
  if (trimmed.length === 0) return '';
  if (quote.length > 0 && trimmed.includes(quote)) {
    return trimmed
      .replace(quote, '')
      .split('\n')
      .filter(line => line.trim() !== '---')
      .join('\n')
      .trim();
  }
  return trimmed;
}

function fullTimestamp(ts: number | null): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

function shortTime(ts: number | null): string {
  if (!ts) return '—';
  const date = new Date(ts);
  const now = new Date();
  const time = date.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
  if (date.toDateString() === now.toDateString()) return time;
  const day = date.toLocaleDateString('en-GB', {day: 'numeric', month: 'short'});
  return date.getFullYear() === now.getFullYear() ? day : `${day} ${String(date.getFullYear()).slice(-2)}`;
}

function optionLabel(item: RecipientSuggestion): string {
  return `${item.label} — ${item.address} (${item.detail})`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the selection-based fallback
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

export function FormsScreen() {
  const [tab, setTab] = useState<Tab>('forms');

  // ---- forms list + editor -------------------------------------------------
  const [forms, setForms] = useState<FormItem[] | null>(null);
  const [formsError, setFormsError] = useState(false);
  const [recipients, setRecipients] = useState<RecipientsResponse | null>(null);
  const [editingForm, setEditingForm] = useState<FormItem | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [name, setName] = useState('');
  const [recipient, setRecipient] = useState('');
  const [originsText, setOriginsText] = useState('');
  const [redirect, setRedirect] = useState('');
  const [emailField, setEmailField] = useState('email');
  const [inboxTag, setInboxTag] = useState('');
  const [token, setToken] = useState('');
  const [active, setActive] = useState(true);
  const [storeSubmissions, setStoreSubmissions] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  // ---- submissions list + detail/reply ------------------------------------
  const [filterFormId, setFilterFormId] = useState('');
  const [submissions, setSubmissions] = useState<SubmissionListItem[] | null>(null);
  const [submissionsTotal, setSubmissionsTotal] = useState(0);
  const [submissionsError, setSubmissionsError] = useState(false);
  const [selectedSubmissionId, setSelectedSubmissionId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SubmissionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [replyNotice, setReplyNotice] = useState<{tone: 'ok' | 'error'; text: string} | null>(null);
  const [replying, setReplying] = useState(false);
  const detailRequest = useRef(0);

  const loadForms = useCallback(async (): Promise<FormItem[] | null> => {
    const result = await fetchForms();
    if (result.ok) {
      setForms(result.data.items);
      setFormsError(false);
      return result.data.items;
    }
    setFormsError(true);
    return null;
  }, []);

  const loadSubmissions = useCallback(async (formId: string): Promise<SubmissionListItem[] | null> => {
    const result = await fetchSubmissions({...(formId ? {formId} : {}), limit: 100});
    if (result.ok) {
      setSubmissions(result.data.items);
      setSubmissionsTotal(result.data.total);
      setSubmissionsError(false);
      return result.data.items;
    }
    setSubmissionsError(true);
    return null;
  }, []);

  useEffect(() => {
    void loadForms();
    void (async () => {
      const result = await fetchRecipients();
      if (result.ok) setRecipients(result.data);
    })();
  }, [loadForms]);

  useEffect(() => {
    if (tab === 'forms') void loadForms();
    else void loadSubmissions(filterFormId);
  }, [tab, filterFormId, loadForms, loadSubmissions]);

  // Reset the reply box when another submission is opened; inside one
  // submission the prefill is reset again after a reply is sent (replied_at
  // changes) while keeping the "Reply sent" notice visible.
  const detailId = detail?.id ?? null;
  const detailRepliedAt = detail?.replied_at ?? null;
  useEffect(() => {
    if (!detailId) {
      setReplyText('');
      setReplyNotice(null);
      return;
    }
    setReplyText(detail ? `\n\n---\n${detail.reply_quote}` : '');
    setReplyNotice(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailId]);
  useEffect(() => {
    if (!detailId || detailRepliedAt === null) return;
    setReplyText(`\n\n---\n${detail?.reply_quote ?? ''}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailId, detailRepliedAt]);

  const unreadTotal = (forms ?? []).reduce((sum, form) => sum + form.submissions.unread, 0);
  const endpoint = editingForm ? endpointFor(editingForm.public_token) : '';
  const embed = endpoint ? embedSnippet(endpoint, emailField) : '';
  const replyAbove = detail ? bodyAboveQuote(replyText, detail.reply_quote) : '';
  const canSendReply =
    detail !== null && detail.visitor_email !== null && !replying && replyAbove.length > 0;

  function fillEditor(form: FormItem): void {
    setEditingForm(form);
    setIsNew(false);
    setName(form.name);
    setRecipient(form.recipient_address);
    setOriginsText(form.allowed_origins.join('\n'));
    setRedirect(form.success_redirect ?? '');
    setEmailField(form.email_field);
    setInboxTag(form.inbox_tag ?? '');
    setActive(form.active);
    setStoreSubmissions(form.store_submissions);
    setToken('');
    setConfirmDelete(false);
  }

  function selectForm(form: FormItem): void {
    fillEditor(form);
    setNotice(null);
  }

  function startNewForm(): void {
    setEditingForm(null);
    setIsNew(true);
    setName('');
    setRecipient(recipients?.items.find(item => item.selectable)?.address ?? '');
    setOriginsText('');
    setRedirect('');
    setEmailField('email');
    setInboxTag('');
    setToken('');
    setActive(true);
    setStoreSubmissions(true);
    setConfirmDelete(false);
    setNotice(null);
  }

  async function copyText(text: string, okMessage: string): Promise<void> {
    const copied = await copyToClipboard(text);
    setNotice({
      tone: copied ? 'ok' : 'warn',
      text: copied ? okMessage : 'Copy failed — select the text and copy it manually.',
    });
  }

  async function saveForm(): Promise<void> {
    if (saving || busyAction !== null) return;
    const cleanName = name.trim();
    const cleanRecipient = recipient.trim();
    if (cleanName.length === 0) {
      setNotice({tone: 'error', text: 'Name is required.'});
      return;
    }
    if (cleanRecipient.length === 0) {
      setNotice({tone: 'error', text: 'Recipient email is required.'});
      return;
    }
    const origins = originsText
      .split(/[\n,]+/)
      .map(part => part.trim())
      .filter(part => part.length > 0);
    const payload = {
      name: cleanName,
      recipient_address: cleanRecipient,
      allowed_origins: origins,
      success_redirect: redirect.trim().length > 0 ? redirect.trim() : null,
      email_field: emailField.trim() || 'email',
      active,
      store_submissions: storeSubmissions,
    };
    const cleanInboxTag = inboxTag.trim();
    setSaving(true);
    setNotice(null);
    if (isNew) {
      const customToken = token.trim();
      const result = await createForm({
        ...payload,
        // Empty on create = derive the default `form-<public token>` server-side.
        ...(cleanInboxTag.length > 0 ? {inbox_tag: cleanInboxTag} : {}),
        ...(customToken.length > 0 ? {public_token: customToken} : {}),
      });
      setSaving(false);
      if (!result.ok) {
        setNotice({tone: 'error', text: result.message});
        return;
      }
      fillEditor(result.data.item);
      setNotice({
        tone: 'ok',
        text: `Form created — endpoint ${endpointFor(result.data.item.public_token)}.`,
      });
      void loadForms();
      return;
    }
    if (!editingForm) return;
    // Empty on an existing form = disable auto-tagging for its notifications.
    const result = await updateForm(editingForm.id, {...payload, inbox_tag: cleanInboxTag});
    setSaving(false);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    fillEditor(result.data.item);
    setNotice({tone: 'ok', text: 'Changes saved.'});
    void loadForms();
  }

  async function rotateToken(): Promise<void> {
    if (!editingForm || busyAction !== null) return;
    const formId = editingForm.id;
    setBusyAction('rotate');
    setNotice(null);
    const result = await rotateFormToken(formId);
    setBusyAction(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    fillEditor(result.data.item);
    setNotice({
      tone: 'ok',
      text: `Token rotated — the old endpoint no longer works. New endpoint: ${endpointFor(result.data.item.public_token)}`,
    });
    void loadForms();
  }

  async function tagExisting(): Promise<void> {
    if (!editingForm || busyAction !== null) return;
    const formId = editingForm.id;
    setBusyAction('tag');
    setNotice(null);
    const result = await tagExistingNotifications(formId);
    setBusyAction(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    const data = result.data;
    const tagList = data.tags.map(tag => `“${tag}”`).join(' + ');
    if (data.reason === 'external_recipient') {
      setNotice({
        tone: 'warn',
        text: 'The recipient is an external address, so its notifications never reach a local mailbox — nothing to tag here.',
      });
      return;
    }
    if (data.reason === 'inbox_tag_disabled') {
      setNotice({
        tone: 'warn',
        text: 'Inbox category is disabled. Set a category and save, then run this again to tag older notifications.',
      });
      return;
    }
    if (data.tagged > 0) {
      setNotice({
        tone: 'ok',
        text: `Tagged ${data.tagged} existing notification${data.tagged === 1 ? '' : 's'} under ${tagList} in ${data.account ?? 'the recipient mailbox'} — open Mail → Categories to see them.`,
      });
      return;
    }
    if (data.matched > 0) {
      setNotice({
        tone: 'ok',
        text: `All ${data.matched} existing notification${data.matched === 1 ? '' : 's'} already carry ${tagList} — nothing new to tag.`,
      });
      return;
    }
    setNotice({
      tone: 'warn',
      text: `No existing notifications found in ${data.account ?? 'the recipient mailbox'} for this form (matches sender + notification subject). New submissions are tagged automatically.`,
    });
  }

  async function removeForm(): Promise<void> {
    if (!editingForm || busyAction !== null) return;
    const formId = editingForm.id;
    setBusyAction('delete');
    setNotice(null);
    const result = await deleteForm(formId);
    setBusyAction(null);
    if (!result.ok) {
      setConfirmDelete(false);
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setEditingForm(null);
    setIsNew(false);
    setConfirmDelete(false);
    setNotice({tone: 'ok', text: 'Form deleted along with its submissions.'});
    if (filterFormId === formId) {
      setFilterFormId('');
      setSelectedSubmissionId(null);
      setDetail(null);
      setSubmissions(null);
    }
    await loadForms();
    if (tab === 'submissions') await loadSubmissions(filterFormId === formId ? '' : filterFormId);
  }

  function resetSelection(): void {
    detailRequest.current += 1;
    setSelectedSubmissionId(null);
    setDetail(null);
    setDetailLoading(false);
    setReplyText('');
    setReplyNotice(null);
  }

  function changeFilter(formId: string): void {
    setFilterFormId(formId);
    setSubmissions(null);
    setSubmissionsTotal(0);
    resetSelection();
  }

  async function openSubmission(item: SubmissionListItem): Promise<void> {
    const requestId = detailRequest.current + 1;
    detailRequest.current = requestId;
    setSelectedSubmissionId(item.id);
    setDetail(null);
    setDetailLoading(true);
    setReplyNotice(null);
    setReplyText('');

    // Opening marks the submission read: update the list + form unread counts
    // optimistically, then persist and refetch the list if the PATCH failed.
    if (!item.read) {
      setSubmissions(previous =>
        previous ? previous.map(row => (row.id === item.id ? {...row, read: true} : row)) : previous,
      );
      setForms(previous =>
        previous
          ? previous.map(form =>
              form.id === item.form_id && form.submissions.unread > 0
                ? {...form, submissions: {...form.submissions, unread: form.submissions.unread - 1}}
                : form,
            )
          : previous,
      );
      void setSubmissionRead(item.id, true).then(result => {
        if (!result.ok) void loadSubmissions(filterFormId);
      });
    }

    const result = await fetchSubmission(item.id);
    if (detailRequest.current !== requestId) return;
    setDetailLoading(false);
    if (result.ok) {
      setDetail(result.data.item);
    } else {
      setDetail(null);
      setReplyNotice({tone: 'error', text: result.message});
    }
  }

  async function sendReply(): Promise<void> {
    if (!detail || !canSendReply) return;
    setReplying(true);
    setReplyNotice(null);
    const result = await sendSubmissionReply(detail.id, {text: replyText});
    setReplying(false);
    if (!result.ok) {
      setReplyNotice({tone: 'error', text: result.message});
      return;
    }
    setReplyNotice({tone: 'ok', text: `Reply sent to ${detail.visitor_email}.`});
    const refreshed = await fetchSubmission(detail.id);
    if (refreshed.ok) setDetail(refreshed.data.item);
    void loadSubmissions(filterFormId);
    void loadForms();
  }

  // ---- render: forms tab ---------------------------------------------------
  function renderFormsTab() {
    return (
      <>
        {notice ? (
          <div style={{display: 'flex', alignItems: 'center', gap: 8, margin: '0 26px 10px'}}>
            <span
              className={`badge ${notice.tone === 'ok' ? 'ok' : notice.tone === 'warn' ? 'warn' : ''}`}
              style={notice.tone === 'error' ? {background: 'var(--err-bg)', color: 'var(--error)'} : undefined}>
              {notice.tone === 'ok' ? 'ok' : notice.tone === 'warn' ? 'attention' : 'error'}
            </span>
            <span style={{fontSize: 12, color: 'var(--ink2)'}}>{notice.text}</span>
          </div>
        ) : null}
        <div className="forms-roster">
          <div style={{minWidth: 0}}>
            <div style={{display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10}}>
              <button id="mm-form-new" className="btn primary sm" onClick={startNewForm}>
                <Plus size={14} strokeWidth={1.8} aria-hidden />
                New form
              </button>
              <span style={{fontSize: 11, color: 'var(--ink3)'}}>
                {forms === null
                  ? 'Loading…'
                  : `${forms.length} form${forms.length === 1 ? '' : 's'} · ${unreadTotal} unread submission${unreadTotal === 1 ? '' : 's'}`}
              </span>
            </div>
            <div className="mtable forms-table">
              <div className="mhead" style={{gridTemplateColumns: FIELD_GRID}}>
                <span>Form</span>
                <span>Recipient</span>
                <span>Submissions</span>
                <span>Status</span>
                <span />
              </div>
              {forms === null && !formsError ? (
                <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                  Loading forms…
                </div>
              ) : null}
              {formsError ? (
                <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--error)'}}>
                  Could not load forms from the API.
                </div>
              ) : null}
              {forms !== null && forms.length === 0 ? (
                <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                  No forms yet — create one to get a public endpoint and embed snippet.
                </div>
              ) : null}
              {(forms ?? []).map(form => {
                const selected = editingForm?.id === form.id;
                const path = `/api/forms/${form.public_token}`;
                return (
                  <div
                    key={form.id}
                    id={`mm-form-row-${form.public_token}`}
                    className={`mrow2${selected ? ' sel' : ''}`}
                    style={{gridTemplateColumns: FIELD_GRID}}
                    onClick={() => selectForm(form)}>
                    <div style={{minWidth: 0}}>
                      <div className="nm2">{form.name}</div>
                      <div
                        title={endpointFor(form.public_token)}
                        style={{
                          fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
                          fontSize: 10,
                          color: 'var(--ink3)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          marginTop: 1,
                        }}>
                        {path}
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          marginTop: 3,
                          minWidth: 0,
                        }}>
                        <span
                          id={`mm-form-tag-${form.public_token}`}
                          className="badge"
                          title={
                            form.inbox_tag
                              ? `Mail → Categories: forms + ${form.inbox_tag}`
                              : 'Auto-tagging is disabled for this form'
                          }
                          style={{
                            flex: 'none',
                            fontFamily: form.inbox_tag
                              ? 'ui-monospace,SFMono-Regular,Menlo,monospace'
                              : undefined,
                            fontSize: form.inbox_tag ? 10 : undefined,
                            color: form.inbox_tag ? undefined : 'var(--ink3)',
                          }}>
                          {form.inbox_tag || 'no category'}
                        </span>
                        <span
                          title="Form notifications are filed under Mail → Categories; click a category there to see only that form's mail"
                          style={{
                            fontSize: 10,
                            color: 'var(--ink3)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}>
                          Mail → Categories
                        </span>
                      </div>
                    </div>
                    <span
                      className="ow2"
                      style={{marginTop: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'}}
                      title={form.recipient_address}>
                      {form.recipient_address}
                    </span>
                    <span style={{fontSize: 12, color: 'var(--ink2)'}}>
                      {form.submissions.total}
                      {form.submissions.unread > 0 ? (
                        <span style={{color: 'var(--ink3)'}}> · {form.submissions.unread} unread</span>
                      ) : null}
                    </span>
                    <span className={`badge ${form.active ? 'ok' : 'warn'}`}>
                      {form.active ? 'active' : 'inactive'}
                    </span>
                    <span style={{color: 'var(--ink3)', display: 'inline-flex'}}>
                      <ChevronRight size={15} strokeWidth={1.7} aria-hidden />
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <aside className="drawer form-editor">
            {!editingForm && !isNew ? (
              <div style={{fontSize: 12, color: 'var(--ink3)', lineHeight: 1.6}}>
                Select a form to edit it, or create a new one. The public endpoint, CORS origins
                and a copy-ready embed snippet appear here.
              </div>
            ) : (
              <>
                <div style={{display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10}}>
                  <h3 style={{margin: 0, fontSize: 14}}>{isNew ? 'New form' : editingForm?.name}</h3>
                  {!isNew && editingForm ? (
                    <span className={`badge ${editingForm.active ? 'ok' : 'warn'}`}>
                      {editingForm.active ? 'active' : 'inactive'}
                    </span>
                  ) : null}
                  <div style={{flex: 1}} />
                  {!isNew && editingForm ? (
                    <button
                      id="mm-form-rotate"
                      className="btn secondary sm"
                      title="Replace the public token; the old endpoint stops working"
                      disabled={busyAction !== null || saving}
                      onClick={() => void rotateToken()}>
                      <RotateCw size={13} strokeWidth={1.7} aria-hidden />
                      {busyAction === 'rotate' ? 'Rotating…' : 'Rotate token'}
                    </button>
                  ) : null}
                </div>

                <div style={{marginBottom: 10}}>
                  <label style={LABEL} htmlFor="mm-form-name">
                    Name
                  </label>
                  <input
                    id="mm-form-name"
                    style={FIELD}
                    value={name}
                    onChange={event => setName(event.target.value)}
                    placeholder="Contact staticlabs.ro"
                    spellCheck={false}
                  />
                </div>

                <div style={{marginBottom: 10}}>
                  <label style={LABEL} htmlFor="mm-form-recipient">
                    Recipient
                  </label>
                  <input
                    id="mm-form-recipient"
                    list="mm-form-recipient-options"
                    style={FIELD}
                    value={recipient}
                    onChange={event => setRecipient(event.target.value)}
                    placeholder="hello@staticlabs.ro or external@example.com"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <datalist id="mm-form-recipient-options">
                    {(recipients?.items ?? [])
                      .filter(item => item.selectable)
                      .map(item => (
                        <option key={item.address} value={item.address}>
                          {optionLabel(item)}
                        </option>
                      ))}
                  </datalist>
                  <div style={HINT}>
                    Pick a mailbox or alias
                    {recipients && recipients.domains.length > 0
                      ? ` (domains: ${recipients.domains.join(', ')})`
                      : ''}{' '}
                    or type any external email address. Catch-all rules (*@domain) cannot receive
                    form notifications.
                  </div>
                </div>

                <div style={{marginBottom: 10}}>
                  <label style={LABEL} htmlFor="mm-form-inbox-tag">
                    Inbox category
                  </label>
                  <input
                    id="mm-form-inbox-tag"
                    style={{...FIELD, fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace'}}
                    value={inboxTag}
                    onChange={event => setInboxTag(event.target.value)}
                    placeholder={isNew ? 'form-<public token> (default)' : `form-${editingForm?.public_token ?? 'token'}`}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <div style={HINT}>
                    Notifications are filed under <b>Mail → Categories</b> as <b>forms</b> plus this
                    category (e.g. <b>form-contact</b>); clicking it shows only this form's mail.
                    Lowercase a–z, 0–9, dot, dash or underscore, max 32 chars. Empty on a new form
                    uses <b>form-&lt;public token&gt;</b>; clear it on a saved form to stop tagging.
                  </div>
                </div>

                {isNew ? (
                  <div style={{marginBottom: 10}}>
                    <label style={LABEL} htmlFor="mm-form-token">
                      Public token (optional)
                    </label>
                    <input
                      id="mm-form-token"
                      style={FIELD}
                      value={token}
                      onChange={event => setToken(event.target.value)}
                      placeholder="contact — leave empty for a random token"
                      spellCheck={false}
                      autoComplete="off"
                    />
                    <div style={HINT}>
                      Lowercase letters, digits and inner hyphens (2–41 chars). The endpoint becomes{' '}
                      <b>/api/forms/&lt;token&gt;</b>; use a custom token such as <b>contact</b>{' '}
                      when the site posts to a fixed URL. Leave empty for a random unguessable
                      token.
                    </div>
                  </div>
                ) : null}

                <div style={{marginBottom: 10}}>
                  <label style={LABEL} htmlFor="mm-form-origins">
                    Allowed origins (CORS)
                  </label>
                  <textarea
                    id="mm-form-origins"
                    style={{...FIELD, height: 'auto', minHeight: 62, padding: '6px 9px', lineHeight: 1.5, resize: 'vertical'}}
                    value={originsText}
                    onChange={event => setOriginsText(event.target.value)}
                    placeholder={'https://staticlabs.ro\nhttps://www.staticlabs.ro'}
                    spellCheck={false}
                  />
                  <div style={HINT}>
                    One origin per line (scheme://host[:port], no path). <b>*</b> allows any origin.
                    Browser requests from other origins get 403; server-to-server posts without an
                    Origin header are not blocked. No origins = no cross-origin browser posts.
                  </div>
                </div>

                <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 10}}>
                  <div>
                    <label style={LABEL} htmlFor="mm-form-redirect">
                      Success redirect
                    </label>
                    <input
                      id="mm-form-redirect"
                      style={FIELD}
                      value={redirect}
                      onChange={event => setRedirect(event.target.value)}
                      placeholder="https://staticlabs.ro/thanks"
                      spellCheck={false}
                    />
                  </div>
                  <div>
                    <label style={LABEL} htmlFor="mm-form-email-field">
                      Email field
                    </label>
                    <input
                      id="mm-form-email-field"
                      style={FIELD}
                      value={emailField}
                      onChange={event => setEmailField(event.target.value)}
                      placeholder="email"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </div>
                </div>
                <div style={{...HINT, marginTop: -4, marginBottom: 12}}>
                  The redirect applies only to browser form posts (urlencoded body, non-JSON
                  Accept). JSON requests and <b>Accept: application/json</b> always get 200 JSON.
                  The email field identifies the visitor for Reply-To and in-app Reply.
                </div>

                <div style={{display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 12}}>
                  <label style={TOGGLE} htmlFor="mm-form-active">
                    <input
                      id="mm-form-active"
                      type="checkbox"
                      checked={active}
                      onChange={event => setActive(event.target.checked)}
                    />
                    Active — public endpoint accepts submissions
                  </label>
                  <label style={TOGGLE} htmlFor="mm-form-store">
                    <input
                      id="mm-form-store"
                      type="checkbox"
                      checked={storeSubmissions}
                      onChange={event => setStoreSubmissions(event.target.checked)}
                    />
                    Store submissions
                  </label>
                </div>

                <div style={{display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8}}>
                  <button
                    id="mm-form-save"
                    className="btn primary sm"
                    disabled={saving || busyAction !== null}
                    onClick={() => void saveForm()}>
                    {saving ? 'Saving…' : isNew ? 'Create form' : 'Save changes'}
                  </button>
                  {!isNew && editingForm ? (
                    <button
                      id="mm-form-tag-existing"
                      className="btn secondary sm"
                      title={`Add the form's category (forms + ${editingForm.inbox_tag || 'none'}) to notifications already in the recipient's mailbox`}
                      disabled={busyAction !== null || saving}
                      onClick={() => void tagExisting()}>
                      <Tag size={13} strokeWidth={1.7} aria-hidden />
                      {busyAction === 'tag' ? 'Tagging…' : 'Tag existing notifications'}
                    </button>
                  ) : null}
                  {!isNew && editingForm ? (
                    confirmDelete ? (
                      <>
                        <button
                          id="mm-form-delete-confirm"
                          className="btn sm"
                          style={{background: 'var(--danger)', color: 'var(--on-danger)'}}
                          disabled={busyAction !== null || saving}
                          onClick={() => void removeForm()}>
                          <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                          {busyAction === 'delete' ? 'Deleting…' : 'Confirm delete'}
                        </button>
                        <button className="btn ghost sm" onClick={() => setConfirmDelete(false)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        id="mm-form-delete"
                        className="btn ghost sm"
                        style={{color: 'var(--error)'}}
                        disabled={busyAction !== null || saving}
                        onClick={() => setConfirmDelete(true)}>
                        <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                        Delete
                      </button>
                    )
                  ) : null}
                  {isNew ? (
                    <button
                      className="btn ghost sm"
                      onClick={() => {
                        setIsNew(false);
                        setEditingForm(null);
                        setNotice(null);
                      }}>
                      Cancel
                    </button>
                  ) : null}
                </div>
                {confirmDelete ? (
                  <div style={{fontSize: 11, color: 'var(--error)', marginBottom: 10, lineHeight: 1.5}}>
                    Deleting this form also deletes all of its submissions. This cannot be undone.
                  </div>
                ) : null}

                {!isNew && editingForm ? (
                  <>
                    <div style={{borderTop: '1px solid var(--line)', margin: '6px 0 12px'}} />
                    <div style={{display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6}}>
                      <label style={{...LABEL, marginBottom: 0}} htmlFor="mm-form-endpoint">
                        Public endpoint
                      </label>
                      <div style={{flex: 1}} />
                      <button
                        id="mm-form-copy-endpoint"
                        className="btn secondary sm"
                        onClick={() => void copyText(endpoint, 'Endpoint copied to clipboard.')}>
                        <Copy size={13} strokeWidth={1.7} aria-hidden />
                        Copy
                      </button>
                    </div>
                    <input
                      id="mm-form-endpoint"
                      readOnly
                      value={endpoint}
                      onFocus={event => event.currentTarget.select()}
                      style={{
                        ...FIELD,
                        fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
                        fontSize: 11,
                        color: 'var(--ink2)',
                        background: 'var(--table-head-bg)',
                      }}
                    />
                    <div style={{display: 'flex', alignItems: 'center', gap: 8, margin: '14px 0 6px'}}>
                      <label style={{...LABEL, marginBottom: 0}} htmlFor="mm-form-embed">
                        Embed snippet
                      </label>
                      <div style={{flex: 1}} />
                      <button
                        id="mm-form-copy-embed"
                        className="btn secondary sm"
                        onClick={() => void copyText(embed, 'Embed snippet copied to clipboard.')}>
                        <Copy size={13} strokeWidth={1.7} aria-hidden />
                        Copy
                      </button>
                    </div>
                    <textarea
                      id="mm-form-embed"
                      className="form-snippet"
                      readOnly
                      wrap="soft"
                      value={embed}
                      onFocus={event => event.currentTarget.select()}
                    />
                    <div style={HINT}>
                      Posts urlencoded to the endpoint with a hidden <b>_gotcha</b> honeypot and the{' '}
                      <b>{emailField.trim() || 'email'}</b> field. JSON posts and{' '}
                      <b>Accept: application/json</b> always get <b>200 {'{ok:true}'}</b>; browser
                      form posts 303 to the success URL when one is set.
                    </div>
                  </>
                ) : null}
              </>
            )}
          </aside>
        </div>
      </>
    );
  }

  // ---- render: submissions tab --------------------------------------------
  function renderSubmissionsTab() {
    return (
      <div className="forms-roster">
        <div style={{minWidth: 0}}>
          <div style={{display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap'}}>
            <select
              id="mm-sub-form-filter"
              aria-label="Filter submissions by form"
              className="filter"
              style={{marginLeft: 0, height: 30, padding: '0 9px', background: 'var(--surface)'}}
              value={filterFormId}
              onChange={event => changeFilter(event.target.value)}>
              <option value="">All forms</option>
              {(forms ?? []).map(form => (
                <option key={form.id} value={form.id}>
                  {form.name}
                </option>
              ))}
            </select>
            <span style={{fontSize: 11, color: 'var(--ink3)'}}>
              {submissions === null
                ? 'Loading…'
                : `${submissionsTotal} submission${submissionsTotal === 1 ? '' : 's'} · ${unreadTotal} unread`}
            </span>
            <div style={{flex: 1}} />
            <button
              id="mm-sub-refresh"
              className="btn ghost sm"
              onClick={() => {
                void loadSubmissions(filterFormId);
                void loadForms();
              }}>
              <RefreshCw size={13} strokeWidth={1.7} aria-hidden />
              Refresh
            </button>
          </div>

          <div className="mtable forms-table">
            <div className="mhead" style={{gridTemplateColumns: SUB_GRID}}>
              <span />
              <span>Visitor</span>
              <span>Form</span>
              <span>Received</span>
              <span>Status</span>
            </div>
            {submissions === null && !submissionsError ? (
              <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                Loading submissions…
              </div>
            ) : null}
            {submissionsError ? (
              <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--error)'}}>
                Could not load submissions from the API.
              </div>
            ) : null}
            {submissions !== null && submissions.length === 0 ? (
              <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                No submissions yet — post to a public endpoint and it shows up here.
              </div>
            ) : null}
            {(submissions ?? []).map(item => {
              const selected = selectedSubmissionId === item.id;
              return (
                <div
                  key={item.id}
                  id={`mm-sub-row-${item.id}`}
                  className={`mrow2${selected ? ' sel' : ''}`}
                  style={{gridTemplateColumns: SUB_GRID}}
                  onClick={() => void openSubmission(item)}>
                  <span
                    aria-label={item.read ? undefined : 'unread'}
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: item.read ? 'transparent' : 'var(--info)',
                      justifySelf: 'center',
                    }}
                  />
                  <div style={{minWidth: 0}}>
                    <div style={{display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0}}>
                      <span
                        className="nm2"
                        style={{
                          fontWeight: item.read ? 600 : 750,
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}>
                        {item.visitor_name || item.visitor_email || '(no email)'}
                      </span>
                      {item.visitor_name && item.visitor_email ? (
                        <span
                          style={{
                            fontSize: 11,
                            color: 'var(--ink3)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}>
                          {item.visitor_email}
                        </span>
                      ) : null}
                    </div>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: 'var(--ink3)',
                        marginTop: 2,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}>
                      {item.preview || '(empty submission)'}
                    </div>
                  </div>
                  <span style={{minWidth: 0}}>
                    <span
                      className="badge"
                      style={{
                        maxWidth: '100%',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        display: 'inline-block',
                        verticalAlign: 'middle',
                      }}
                      title={item.form_name}>
                      {item.form_name}
                    </span>
                  </span>
                  <span style={{fontSize: 11.5, color: 'var(--ink2)'}} title={fullTimestamp(item.created_at)}>
                    {shortTime(item.created_at)}
                  </span>
                  <span>{item.replied ? <span className="badge ok">replied</span> : null}</span>
                </div>
              );
            })}
          </div>
        </div>

        <aside className="drawer form-editor">
          {!selectedSubmissionId ? (
            <div style={{fontSize: 12, color: 'var(--ink3)', lineHeight: 1.6}}>
              Select a submission to read its fields and reply by email. Opening it marks it read.
            </div>
          ) : detailLoading && !detail ? (
            <div style={{fontSize: 12, color: 'var(--ink3)'}}>Loading submission…</div>
          ) : detail ? (
            <>
              <div style={{display: 'flex', alignItems: 'flex-start', gap: 6, marginBottom: 8}}>
                <div style={{minWidth: 0, flex: 1}}>
                  <h3 style={{fontSize: 15, margin: 0, lineHeight: 1.25}}>
                    {detail.visitor_name || detail.visitor_email || 'Anonymous visitor'}
                  </h3>
                  {detail.visitor_name && detail.visitor_email ? (
                    <div style={{fontSize: 11.5, color: 'var(--ink3)', marginTop: 2}}>
                      {detail.visitor_email}
                    </div>
                  ) : null}
                </div>
                <span className="badge" style={{flex: 'none'}}>
                  {detail.form.name}
                </span>
                {detail.replied ? (
                  <span className="badge ok" style={{flex: 'none'}}>
                    replied
                  </span>
                ) : null}
              </div>

              <div className="rowline">
                <span>Received</span>
                <span>{fullTimestamp(detail.created_at)}</span>
              </div>
              <div className="rowline">
                <span>IP</span>
                <span>{detail.ip || '—'}</span>
              </div>
              <div className="rowline">
                <span>Form</span>
                <span>{detail.form.name}</span>
              </div>
              {detail.replied_at ? (
                <div className="rowline">
                  <span>Replied</span>
                  <span>{fullTimestamp(detail.replied_at)}</span>
                </div>
              ) : null}
              {detail.reply?.subject ? (
                <div className="rowline">
                  <span>Reply subject</span>
                  <span>{detail.reply.subject}</span>
                </div>
              ) : null}
              {detail.user_agent ? (
                <div className="rowline">
                  <span>User agent</span>
                  <span
                    title={detail.user_agent}
                    style={{maxWidth: '68%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}>
                    {detail.user_agent}
                  </span>
                </div>
              ) : null}

              <div
                style={{
                  margin: '14px 0 6px',
                  fontSize: 10,
                  letterSpacing: '.1em',
                  textTransform: 'uppercase',
                  color: 'var(--ink3)',
                  fontWeight: 700,
                }}>
                Fields
              </div>
              <div style={{border: '1px solid var(--line)', borderRadius: 10, overflow: 'hidden', background: 'var(--surface)'}}>
                {detail.fields.length === 0 ? (
                  <div style={{padding: '10px 12px', fontSize: 12, color: 'var(--ink3)'}}>No fields.</div>
                ) : (
                  detail.fields.map((field, index) => (
                    <div
                      key={`${field.key}-${index}`}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '122px minmax(0,1fr)',
                        gap: 10,
                        padding: '8px 12px',
                        borderBottom: index === detail.fields.length - 1 ? '0' : '1px solid var(--line2)',
                      }}>
                      <span
                        title={field.key}
                        style={{
                          fontSize: 10.5,
                          letterSpacing: '.06em',
                          textTransform: 'uppercase',
                          color: 'var(--ink3)',
                          fontWeight: 700,
                          paddingTop: 2,
                          overflowWrap: 'anywhere',
                        }}>
                        {field.label}
                      </span>
                      <span
                        style={{
                          fontSize: 12.5,
                          color: 'var(--ink)',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                          lineHeight: 1.55,
                        }}>
                        {field.value || <span style={{color: 'var(--ink4)'}}>—</span>}
                      </span>
                    </div>
                  ))
                )}
              </div>

              <div style={{borderTop: '1px solid var(--line)', margin: '16px 0 12px'}} />
              <div style={{display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6}}>
                <div
                  style={{
                    fontSize: 10,
                    letterSpacing: '.1em',
                    textTransform: 'uppercase',
                    color: 'var(--ink3)',
                    fontWeight: 700,
                  }}>
                  Reply via email
                </div>
                <div style={{flex: 1}} />
                {detail.replied && detail.replied_at ? (
                  <span className="badge ok">replied {shortTime(detail.replied_at)}</span>
                ) : null}
              </div>

              {detail.visitor_email ? (
                <>
                  <div style={{fontSize: 11.5, color: 'var(--ink3)', marginBottom: 8, lineHeight: 1.5}}>
                    Sends from the acting account to{' '}
                    <b style={{color: 'var(--ink2)'}}>{detail.visitor_email}</b> with subject{' '}
                    <b style={{color: 'var(--ink2)'}}>{replySubjectPreview(detail.form.name)}</b>. The
                    quoted submission (below the <b>---</b> line) is sent after your text.
                  </div>
                  <textarea
                    id="mm-sub-reply"
                    aria-label="Reply text"
                    value={replyText}
                    onChange={event => setReplyText(event.target.value)}
                    placeholder="Write your reply…"
                    spellCheck
                    style={{
                      width: '100%',
                      minHeight: 150,
                      border: '1px solid var(--line)',
                      borderRadius: 9,
                      padding: '8px 10px',
                      fontSize: 12.5,
                      lineHeight: 1.6,
                      color: 'var(--ink)',
                      background: 'var(--surface)',
                      outline: 'none',
                      resize: 'vertical',
                      fontFamily: 'inherit',
                    }}
                  />
                  <div style={{display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap'}}>
                    <button
                      id="mm-sub-reply-send"
                      className="btn primary sm"
                      disabled={!canSendReply}
                      onClick={() => void sendReply()}>
                      <Send size={13} strokeWidth={1.7} aria-hidden />
                      {replying ? 'Sending…' : detail.replied ? 'Send another reply' : 'Send reply'}
                    </button>
                    <span style={{fontSize: 10.5, color: 'var(--ink3)'}}>
                      Type above the quoted original; the quote is sent below your reply.
                    </span>
                  </div>
                  {replyNotice ? (
                    <div style={{display: 'flex', alignItems: 'center', gap: 8, marginTop: 8}}>
                      <span
                        className={`badge ${replyNotice.tone === 'ok' ? 'ok' : ''}`}
                        style={replyNotice.tone === 'error' ? {background: 'var(--err-bg)', color: 'var(--error)'} : undefined}>
                        {replyNotice.tone === 'ok' ? 'ok' : 'error'}
                      </span>
                      <span style={{fontSize: 12, color: 'var(--ink2)'}}>{replyNotice.text}</span>
                    </div>
                  ) : null}
                </>
              ) : (
                <div
                  style={{
                    fontSize: 12,
                    color: 'var(--ink3)',
                    lineHeight: 1.6,
                    padding: '10px 12px',
                    border: '1px dashed var(--line)',
                    borderRadius: 9,
                  }}>
                  No visitor email on this submission, so it cannot be replied to by email.
                </div>
              )}
            </>
          ) : (
            <div style={{fontSize: 12, color: 'var(--ink3)'}}>
              {replyNotice ? replyNotice.text : 'Could not load this submission.'}
            </div>
          )}
        </aside>
      </div>
    );
  }

  return (
    <div className="admin" id="mm-forms-screen">
      <div className="adminhead">
        <h1>Forms</h1>
        <span className="badge">{forms?.length ?? 0}</span>
        <div style={{flex: 1}} />
        <span style={{fontSize: 11, color: 'var(--ink3)'}}>
          Public endpoints · submissions stored · reply by email
        </span>
      </div>
      <div className="chips">
        <button
          id="mm-tab-forms"
          className={`chip${tab === 'forms' ? ' on' : ''}`}
          aria-pressed={tab === 'forms'}
          onClick={() => setTab('forms')}>
          Forms
        </button>
        <button
          id="mm-tab-submissions"
          className={`chip${tab === 'submissions' ? ' on' : ''}`}
          aria-pressed={tab === 'submissions'}
          onClick={() => setTab('submissions')}>
          Submissions
          {unreadTotal > 0 ? (
            <span
              style={{
                marginLeft: 6,
                fontSize: 10.5,
                fontWeight: 700,
                padding: '1px 5px',
                borderRadius: 5,
                background: tab === 'submissions' ? 'transparent' : 'var(--chip-bg)',
                color: tab === 'submissions' ? 'var(--on-accent)' : 'var(--ink2)',
              }}>
              {unreadTotal}
            </span>
          ) : null}
        </button>
      </div>
      {tab === 'forms' ? renderFormsTab() : renderSubmissionsTab()}
    </div>
  );
}
