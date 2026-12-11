const app = document.querySelector('#app');
const workspaceLink = document.querySelector('#workspace-link');
const locationUrl = new URL(window.location.href);
const pollId = locationUrl.searchParams.get('poll');
const inviteToken = new URLSearchParams(locationUrl.hash.slice(1)).get('invite');
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const inviteLinks = new Map();
let adminKey = '';
let polls = [];
let selectedPollId = '';
let creatingPoll = false;

function el(tag, attributes, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value === true) element.setAttribute(key, '');
    else if (value !== false && value != null) element.setAttribute(key, value);
  }
  element.append(...children.flat().filter((child) => child != null));
  return element;
}

function button(label, variant = 'primary', options = {}) {
  return el('button', { type: 'button', class: `button button-${variant}`, ...options }, label);
}

function show(node, { focus = false } = {}) {
  app.replaceChildren(node);
  if (focus) {
    const heading = app.querySelector('[data-focus]') ?? app.querySelector('h1');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus({ preventScroll: true });
  }
}

function headingWithText(tag, title, description) {
  return el('div', null, el(tag, null, title), el('p', { class: 'muted' }, description));
}

function messageBox(id) {
  return el('p', { id, class: 'form-message', role: 'alert', hidden: true });
}

function setMessage(element, message = '') {
  element.textContent = message;
  element.hidden = !message;
}

function field(input, label, id) {
  return el('div', { class: 'field' }, el('label', { for: id }, label), input);
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function formattedDate(value) {
  return dateFormat.format(new Date(value));
}

function statusLabel(poll) {
  const open = poll.status === 'open';
  return el('span', { class: `status status-${open ? 'open' : 'closed'}` }, open ? 'Open' : 'Closed');
}

function ballotLink(id, token) {
  const url = new URL('/', window.location.origin);
  url.searchParams.set('poll', id);
  url.hash = new URLSearchParams({ invite: token }).toString();
  return url.href;
}

async function api(path, token, { method = 'GET', body } = {}) {
  const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach Quorum. Check your connection and try again.');
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload === null) {
    const error = new Error(payload?.error?.message ?? 'The server could not complete this request. Try again.');
    error.status = response.status;
    error.code = payload?.error?.code;
    throw error;
  }
  return payload;
}

function setupHome() {
  const form = document.querySelector('#open-ballot-form');
  const input = document.querySelector('#ballot-link');
  const error = document.querySelector('#link-message');
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    let target;
    try {
      target = new URL(input.value.trim(), window.location.origin);
    } catch {
      setMessage(error, 'Paste the complete voting link from your organizer.');
      return;
    }
    if (target.origin !== window.location.origin || target.pathname !== '/' ||
        !target.searchParams.get('poll') || !new URLSearchParams(target.hash.slice(1)).get('invite')) {
      setMessage(error, 'Paste a complete voting link for this Quorum workspace.');
      return;
    }
    window.location.assign(target.href);
  });
  input.addEventListener('input', () => setMessage(error));
}

function renderLogin() {
  document.title = 'Organizer sign-in | Quorum';
  const input = el('input', {
    id: 'organizer-key', name: 'organizer-key', type: 'password', required: true,
    autocomplete: 'off', 'aria-describedby': 'login-error',
  });
  const submit = button('Unlock workspace', 'primary', { type: 'submit' });
  const error = messageBox('login-error');
  const form = el('form', { class: 'access-form' },
    headingWithText('h2', 'Organizer sign-in', 'Enter the organizer key configured for this workspace.'),
    field(input, 'Organizer key', 'organizer-key'), submit, error,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const key = input.value.trim();
    if (!key) {
      setMessage(error, 'Enter your organizer key.');
      return;
    }
    submit.disabled = true;
    setMessage(error);
    try {
      const data = await api('/api/admin/polls', key);
      adminKey = key;
      polls = data.polls;
      selectedPollId = polls[0]?.id ?? '';
      const signOut = button('Sign out', 'outline', { class: 'button button-small button-outline' });
      signOut.addEventListener('click', () => window.location.reload());
      workspaceLink.replaceWith(signOut);
      renderWorkspace({ focus: true });
    } catch (cause) {
      setMessage(error, cause.status === 401 ? 'That organizer key is incorrect.' : cause.message);
    } finally {
      submit.disabled = false;
    }
  });

  show(el('section', { class: 'access-card' },
    el('div', { class: 'organizer-intro' },
      el('h1', null, 'Organizer workspace'),
      el('p', null, 'Create polls, give each person a ballot link, and close voting when you’re ready to share the tally.'),
    ), form,
  ));
}

function organizerOperation(error, action) {
  return async (event) => {
    event.preventDefault();
    const activeButtons = [...app.querySelectorAll('button:not(:disabled)')];
    activeButtons.forEach((control) => { control.disabled = true; });
    setMessage(error);
    try {
      await action();
    } catch (cause) {
      setMessage(error, cause.message);
    } finally {
      activeButtons.forEach((control) => { control.disabled = false; });
    }
  };
}

function updatePoll(poll) {
  if (polls.some((item) => item.id === poll.id)) {
    polls = polls.map((item) => item.id === poll.id ? poll : item);
  } else {
    polls = [poll, ...polls];
  }
  selectedPollId = poll.id;
  creatingPoll = false;
}

function renderWorkspace({ focus = false, notification = '' } = {}) {
  document.title = 'Organizer workspace | Quorum';
  const newPoll = button('New poll');
  newPoll.disabled = creatingPoll;
  newPoll.addEventListener('click', () => {
    creatingPoll = true;
    renderWorkspace({ focus: true });
  });
  const listError = messageBox('poll-list-error');
  const refreshList = button('Refresh polls', 'outline', { class: 'button button-small button-outline', disabled: creatingPoll });
  refreshList.addEventListener('click', organizerOperation(listError, async () => {
    const data = await api('/api/admin/polls', adminKey);
    polls = data.polls;
    if (!polls.some((poll) => poll.id === selectedPollId)) selectedPollId = polls[0]?.id ?? '';
    renderWorkspace({ focus: true });
  }));
  const side = el('aside', { class: 'panel', 'aria-labelledby': 'poll-list-heading' },
    el('div', { class: 'section-heading' }, el('h2', { id: 'poll-list-heading' }, 'Your polls'), refreshList),
    listError,
  );
  if (polls.length) {
    const entries = polls.map((poll) => {
      const choice = el('button', {
        type: 'button', class: 'poll-list-button', disabled: creatingPoll,
        'aria-current': !creatingPoll && selectedPollId === poll.id ? 'true' : null,
      }, el('span', null, poll.title), el('span', null, poll.status === 'open' ? 'Open' : 'Closed'));
      choice.addEventListener('click', () => {
        selectedPollId = poll.id;
        creatingPoll = false;
        renderWorkspace({ focus: true });
      });
      return el('li', null, choice);
    });
    side.append(el('ul', { class: 'poll-list' }, entries));
  } else {
    side.append(el('p', { class: 'muted list-empty' }, 'No polls yet.'));
  }
  const poll = polls.find((item) => item.id === selectedPollId);
  let detail;
  if (creatingPoll) detail = createPollPanel();
  else if (poll) detail = pollPanel(poll, notification);
  else detail = el('section', { class: 'panel stack-tight' },
    el('h2', { 'data-focus': true }, 'Start with a question'),
    el('p', { class: 'muted' }, 'Choose New poll to add a question and its voting options.'),
  );
  show(el('div', null,
    el('div', { class: 'workspace-heading' },
      headingWithText('h1', 'Organizer workspace', 'Manage ballots, invitations, and results.'), newPoll,
    ),
    el('div', { class: 'workspace-grid' }, side, detail),
  ), { focus });
}

function createPollPanel() {
  const title = el('input', { id: 'poll-title', name: 'title', type: 'text', required: true, maxlength: 120, placeholder: 'What should we decide?' });
  const description = el('textarea', { id: 'poll-description', name: 'description', rows: 3, maxlength: 1000 });
  const addOption = button('Add option', 'outline', { class: 'button button-small button-outline' });
  const optionList = el('div', { class: 'stack-tight' });
  const choices = el('fieldset', { class: 'option-fields' }, el('legend', null, 'Voting options'), optionList);
  const error = messageBox('create-error');
  const save = button('Create and open poll', 'primary', { type: 'submit' });
  const cancel = button('Cancel', 'text');
  let fieldId = 0;

  function labelChoices() {
    const rows = [...optionList.children];
    rows.forEach((row, index) => {
      const label = `Option ${index + 1}`;
      const input = row.querySelector('input');
      input.placeholder = label;
      row.querySelector('label').textContent = label;
      const remove = row.querySelector('button');
      remove.hidden = rows.length <= 2;
      remove.setAttribute('aria-label', `Remove ${label.toLowerCase()}`);
    });
    addOption.hidden = rows.length >= 10;
  }

  function appendChoice(focus = false) {
    fieldId += 1;
    const id = `poll-option-${fieldId}`;
    const input = el('input', { id, name: 'option', required: true, type: 'text', maxlength: 80 });
    const remove = button('Remove', 'text', { class: 'button button-small button-text' });
    const row = el('div', { class: 'option-row' },
      el('label', { for: id, class: 'visually-hidden' }, 'Option'), input, remove,
    );
    remove.addEventListener('click', () => {
      const next = row.nextElementSibling ?? row.previousElementSibling;
      row.remove();
      labelChoices();
      next?.querySelector('input')?.focus();
    });
    optionList.append(row);
    labelChoices();
    if (focus) input.focus();
  }

  appendChoice();
  appendChoice();
  addOption.addEventListener('click', () => appendChoice(true));
  cancel.addEventListener('click', () => {
    creatingPoll = false;
    renderWorkspace({ focus: true });
  });

  const form = el('form', { class: 'stack' },
    field(title, 'Question', 'poll-title'), field(description, 'Description (optional)', 'poll-description'),
    el('div', { class: 'stack-tight' }, choices, el('div', null, addOption)),
    error, el('div', { class: 'form-actions' }, save, cancel),
  );
  form.addEventListener('submit', organizerOperation(error, async () => {
    const options = [...optionList.querySelectorAll('input')].map((input) => input.value.trim());
    if (!title.value.trim() || options.some((option) => !option)) {
      throw new Error('Enter a question and fill in every voting option.');
    }
    if (new Set(options.map((option) => option.normalize('NFC').toLowerCase())).size !== options.length) {
      throw new Error('Each voting option must be different.');
    }
    const data = await api('/api/admin/polls', adminKey, {
      method: 'POST', body: { title: title.value.trim(), description: description.value.trim(), options },
    });
    updatePoll(data.poll);
    renderWorkspace({ focus: true, notification: 'Poll opened. Generate links when you’re ready to invite voters.' });
  }));
  return el('section', { class: 'panel stack' }, el('h2', { 'data-focus': true }, 'New poll'), form);
}

function pollPanel(poll, notification) {
  const path = `/api/admin/polls/${encodeURIComponent(poll.id)}`;
  const refreshError = messageBox('refresh-error');
  const refresh = button('Refresh tally', 'outline', { class: 'button button-small button-outline' });
  refresh.addEventListener('click', organizerOperation(refreshError, async () => {
    const data = await api(path, adminKey);
    updatePoll(data.poll);
    renderWorkspace({ focus: true });
  }));
  const header = el('div', { class: 'stack-tight' },
    el('div', { class: 'panel-heading' },
      el('div', { class: 'stack-tight' },
        el('div', null, statusLabel(poll)),
        el('h2', { class: 'poll-title', 'data-focus': true }, poll.title),
      ),
      refresh,
    ),
    el('p', { class: 'muted' }, poll.closedAt ? `Closed ${formattedDate(poll.closedAt)}` : `Opened ${formattedDate(poll.createdAt)}`),
    poll.description ? el('p', { class: 'details-copy' }, poll.description) : null,
    refreshError,
    notification ? el('p', { class: 'notice notice-success', role: 'status' }, notification) : null,
  );
  let invitePanel;
  if (poll.status === 'open' || inviteLinks.has(poll.id)) invitePanel = invitationPanel(poll, path);
  const result = resultsPanel(poll.results, poll.status === 'open' ? 'Current tally' : 'Final results', 'h3');
  if (result) result.classList.add('divider');
  return el('section', { class: 'panel stack' }, header, invitePanel, result,
    poll.status === 'open' ? closePanel(path) : null,
  );
}

function invitationPanel(poll, path) {
  const panel = el('section', { class: 'stack-tight divider' },
    el('h3', null, 'Voter invitations'),
    el('p', { class: 'muted' }, `${plural(poll.issuedInvites, 'link')} issued · ${plural(poll.usedInvites, 'vote')} cast`),
  );
  if (poll.status === 'open') {
    const input = el('input', { id: 'invite-count', name: 'count', type: 'number', min: 1, max: 100, step: 1, required: true, value: 1 });
    const countField = field(input, 'Number of links', 'invite-count');
    countField.classList.add('invite-count');
    const issue = button('Generate links', 'primary', { type: 'submit' });
    const error = messageBox('invite-error');
    const form = el('form', { class: 'inline-form invite-form' }, countField, issue, error);
    form.addEventListener('submit', organizerOperation(error, async () => {
      const count = Number(input.value);
      const data = await api(`${path}/invites`, adminKey, { method: 'POST', body: { count } });
      const links = data.invites.map(({ token }) => ballotLink(poll.id, token));
      inviteLinks.set(poll.id, [...(inviteLinks.get(poll.id) ?? []), ...links]);
      updatePoll({ ...poll, issuedInvites: poll.issuedInvites + links.length });
      renderWorkspace({ focus: true, notification: `${plural(links.length, 'link')} generated. Copy the links before leaving this page.` });
    }));
    panel.append(form);
  }
  const links = inviteLinks.get(poll.id);
  if (links?.length) {
    const list = el('textarea', { id: 'invitation-links', class: 'invite-links', readonly: true, rows: Math.min(links.length + 1, 5), spellcheck: 'false' });
    list.value = links.join('\n');
    const copy = button('Copy all links', 'outline', { class: 'button button-small button-outline' });
    const feedback = el('span', { class: 'field-hint', role: 'status' });
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(list.value);
        feedback.textContent = 'Links copied.';
      } catch {
        list.focus();
        list.select();
        feedback.textContent = 'Links selected. Use your device’s copy command.';
      }
    });
    panel.append(
      field(list, 'Links generated during this sign-in', 'invitation-links'),
      el('p', { class: 'field-hint' }, 'Send one link to each voter. Each link can be used to cast one vote.'),
      el('div', { class: 'link-tools' }, copy, feedback),
    );
  }
  return panel;
}

function closePanel(path) {
  const close = button('Close voting', 'outline');
  const confirm = button('Confirm close', 'danger');
  const cancel = button('Keep voting open', 'text');
  const error = messageBox('close-error');
  const box = el('div', { class: 'close-confirm', hidden: true },
    el('p', null, 'Closing ends voting immediately and lets invitees view the final results.'),
    el('div', { class: 'form-actions' }, confirm, cancel), error,
  );
  close.addEventListener('click', () => {
    close.hidden = true;
    box.hidden = false;
    confirm.focus();
  });
  cancel.addEventListener('click', () => {
    box.hidden = true;
    close.hidden = false;
    setMessage(error);
    close.focus();
  });
  confirm.addEventListener('click', organizerOperation(error, async () => {
    const data = await api(`${path}/close`, adminKey, { method: 'POST', body: {} });
    updatePoll(data.poll);
    renderWorkspace({ focus: true, notification: 'Voting is closed. Invitees can now view the final results.' });
  }));
  return el('div', { class: 'divider' }, close, box);
}

function resultsPanel(results, title, heading) {
  if (!results) return null;
  const resultsId = 'results-heading';
  const items = results.options.map(({ label, votes }) => {
    const percent = results.totalVotes ? (votes / results.totalVotes) * 100 : 0;
    return el('li', null,
      el('div', { class: 'result-label' },
        el('span', null, label), el('span', null, `${plural(votes, 'vote')} · ${Math.round(percent)}%`),
      ),
      el('progress', { class: 'result-meter', value: votes, max: Math.max(results.totalVotes, 1), 'aria-hidden': 'true' }),
    );
  });
  return el('section', { class: 'stack-tight', 'aria-labelledby': resultsId },
    el(heading, { id: resultsId }, title),
    el('p', { class: 'muted' }, `${plural(results.totalVotes, 'vote')} cast`),
    el('ul', { class: 'results-list' }, items),
  );
}

function voterState(title, description, { retry = false } = {}) {
  const panel = el('section', { class: 'panel state-panel stack-tight' },
    headingWithText('h1', title, description),
    el('div', { class: 'form-actions' },
      el('a', { class: 'button button-outline', href: '/' }, 'Back to Quorum'),
    ),
  );
  if (retry) {
    const tryAgain = button('Try again');
    tryAgain.addEventListener('click', () => loadBallot({ focus: true }));
    panel.lastElementChild.prepend(tryAgain);
  }
  return panel;
}

async function loadBallot({ focus = false } = {}) {
  document.title = 'Voting ballot | Quorum';
  const path = `/api/polls/${encodeURIComponent(pollId)}`;
  if (!inviteToken || !/^[a-zA-Z0-9_-]{43}$/.test(inviteToken)) {
    show(voterState('A voting link is needed', 'Open the complete ballot link from your organizer.'), { focus });
    return;
  }
  show(el('section', { class: 'panel state-panel' }, el('p', { role: 'status' }, 'Opening your ballot…')));
  try {
    const { poll } = await api(path, inviteToken);
    renderBallot(poll, path, { focus });
  } catch (cause) {
    if (cause.status === 401 || cause.status === 404) {
      show(voterState('This ballot link could not be opened', 'Check the complete link or ask your organizer for the correct one.'), { focus });
    } else {
      show(voterState('Unable to load your ballot', cause.message, { retry: true }), { focus });
    }
  }
}

function renderBallot(poll, path, { focus = false } = {}) {
  document.title = 'Voting ballot | Quorum';
  const used = poll.voteStatus === 'used';
  const open = poll.status === 'open';
  const header = el('div', { class: 'stack-tight' },
    el('div', { class: 'ballot-meta' }, statusLabel(poll),
      el('span', { class: 'muted' }, poll.closedAt ? `Closed ${formattedDate(poll.closedAt)}` : 'One choice per ballot'),
    ),
    el('h1', { class: 'poll-title' }, poll.title),
    poll.description ? el('p', { class: 'details-copy muted' }, poll.description) : null,
  );
  const confirmation = used ? el('div', { class: 'notice notice-success', role: 'status' },
    el('strong', null, 'Your vote is recorded.'),
    open ? el('p', null, 'Return to this ballot link after voting closes to see the results.') : null,
  ) : null;
  const refresh = button('Refresh ballot', 'outline');
  refresh.addEventListener('click', () => loadBallot({ focus: true }));
  show(el('section', { class: 'ballot-panel stack' }, header, confirmation,
    open && !used ? voteForm(poll, path) : null,
    resultsPanel(poll.results, 'Final results', 'h2'),
    open ? el('div', { class: 'form-actions' }, refresh) : null,
  ), { focus });
}

function voteForm(poll, path) {
  const labels = poll.options.map(({ id, label }) => el('label', { class: 'vote-choice' },
    el('input', { type: 'radio', name: 'option', value: id, required: true }), el('span', null, label),
  ));
  const choices = el('fieldset', { class: 'vote-options' }, el('legend', null, 'Choose one option'), labels);
  const submit = button('Cast vote', 'primary', { type: 'submit', class: 'button button-primary ballot-submit' });
  const error = messageBox('vote-error');
  const form = el('form', { class: 'stack-tight' }, choices,
    el('p', { class: 'field-hint' }, 'You can cast one vote with this link. Your choice is final.'),
    error, submit,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const optionId = new FormData(form).get('option');
    if (!optionId || submit.disabled) return;
    const activeButtons = [...app.querySelectorAll('button:not(:disabled)')];
    activeButtons.forEach((control) => { control.disabled = true; });
    choices.disabled = true;
    setMessage(error);
    try {
      await api(`${path}/votes`, inviteToken, { method: 'POST', body: { optionId } });
      renderBallot({ ...poll, voteStatus: 'used' }, path, { focus: true });
    } catch (cause) {
      if (cause.status === 409) await loadBallot({ focus: true });
      else setMessage(error, cause.message);
    } finally {
      activeButtons.forEach((control) => { control.disabled = false; });
      choices.disabled = false;
    }
  });
  return form;
}

document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  document.querySelector('#main').focus();
});

if (pollId) loadBallot();
else if (locationUrl.searchParams.get('view') === 'admin') renderLogin();
else setupHome();
