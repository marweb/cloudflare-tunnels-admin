/* global document, window */
/**
 * Create / edit drawer. Create: POST /api/tunnels {name, ingress, autoStart}.
 * Edit: PUT /api/tunnels/:name/ingress {ingress}. Validation mirrors the backend.
 */
import { api } from './lib/api.mjs';
import { createModal } from './lib/dialog.mjs';
import { $, debounce, fromTemplate, refs, setLoading, setText } from './lib/dom.mjs';
import { MAX_INGRESS_RULES, normalizeHostname, normalizeService, tunnelNameError, validateRules } from './lib/validate.mjs';

/**
 * @param {{getNames: () => string[], onSaved: (name: string, data: object, mode: 'create'|'edit') => void}} deps
 */
export function createTunnelForm(deps) {
  const dialog = document.getElementById('tunnel-dialog');
  const form = document.getElementById('tunnel-form');
  const title = document.getElementById('tunnel-dialog-title');
  const desc = document.getElementById('tunnel-dialog-desc');
  const nameInput = document.getElementById('tunnel-name');
  const nameError = document.getElementById('tunnel-name-error');
  const nameHint = document.getElementById('tunnel-name-hint');
  const rulesList = document.getElementById('rules-list');
  const addBtn = document.getElementById('add-rule');
  const limitHint = document.getElementById('rules-limit');
  const autostartField = document.getElementById('autostart-field');
  const autostart = document.getElementById('tunnel-autostart');
  const errorBox = document.getElementById('tunnel-form-error');
  const note = document.getElementById('tunnel-form-note');
  const noteText = $('[data-ref="noteText"]', note);
  const preview = document.getElementById('yaml-preview');
  const submit = document.getElementById('tunnel-submit');
  const submitLabel = $('[data-ref="label"]', submit);

  let mode = 'create';
  let editName = '';
  let busy = false;
  let touched = false; // show errors only after first submit or blur
  let rowSeq = 0;
  let editSubmitText = 'Guardar y reiniciar';

  const modal = createModal(dialog, {
    isBusy: () => busy,
    initialFocus: () => (mode === 'create' ? nameInput : $('[data-ref="hostname"]', rulesList)),
    onClose: () => {
      busy = false;
      setLoading(submit, false);
    },
  });

  const rows = () => Array.from(rulesList.children);
  const readRows = () => rows().map((li) => ({ hostname: li._r.hostname.value, service: li._r.service.value }));

  function setFieldError(input, out, message) {
    setText(out, message);
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  function renumber() {
    const list = rows();
    list.forEach((li, i) => {
      const n = i + 1;
      setText(li._r.index, String(n));
      li._r.remove.disabled = list.length <= 1;
      li._r.remove.setAttribute('aria-label', `Quitar ruta ${n}`);
      li._r.remove.title = list.length <= 1 ? 'Debe haber al menos una ruta' : `Quitar ruta ${n}`;
      li._r.presets.setAttribute('aria-label', `Servicios rápidos para la ruta ${n}`);
      li.setAttribute('aria-label', `Ruta ${n}`);
    });
    const full = list.length >= MAX_INGRESS_RULES;
    addBtn.disabled = full;
    limitHint.hidden = !full;
  }

  function addRow(rule = { hostname: '', service: '' }, focus = false) {
    if (rows().length >= MAX_INGRESS_RULES) return;
    const li = fromTemplate('tpl-rule');
    const r = refs(li);
    li._r = r;
    const id = `rule-${++rowSeq}`;
    r.hostname.id = `${id}-host`;
    r.service.id = `${id}-service`;
    r.hostLabel.htmlFor = r.hostname.id;
    r.serviceLabel.htmlFor = r.service.id;
    r.hostError.id = `${id}-host-error`;
    r.serviceError.id = `${id}-service-error`;
    r.hostname.setAttribute('aria-describedby', r.hostError.id);
    r.service.setAttribute('aria-describedby', r.serviceError.id);
    r.hostname.value = rule.hostname || '';
    r.service.value = rule.service || '';

    r.hostname.addEventListener('blur', () => {
      r.hostname.value = normalizeHostname(r.hostname.value);
      if (r.hostname.value) touched = true;
      validate();
    });
    r.service.addEventListener('blur', () => {
      r.service.value = normalizeService(r.service.value);
      if (r.service.value) touched = true;
      validate();
    });
    r.presets.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-preset]');
      if (!chip) return;
      r.service.value = chip.dataset.preset;
      r.service.focus();
      const end = r.service.value.length;
      r.service.setSelectionRange(end, end);
      validateSoon();
    });
    r.remove.addEventListener('click', () => {
      const next = li.nextElementSibling || li.previousElementSibling;
      li.remove();
      renumber();
      validate();
      if (next && next._r) next._r.hostname.focus();
      else addBtn.focus();
    });
    rulesList.append(li);
    renumber();
    if (focus) r.hostname.focus();
  }

  function renderPreview(name, value) {
    const lines = [`tunnel: <uuid de ${name || 'nuevo-túnel'}>`, 'credentials-file: /home/appuser/.cloudflared/<uuid>.json', 'ingress:'];
    for (const r of value) {
      lines.push(`  - hostname: ${r.hostname || '…'}`);
      lines.push(`    service: ${r.service || '…'}`);
    }
    lines.push('  - service: http_status:404');
    preview.textContent = lines.join('\n');
  }

  /** Validate everything; returns {ok, value}. Shows errors only once touched. */
  function validate() {
    const name = mode === 'create' ? nameInput.value.trim() : editName;
    const existing = mode === 'create' ? deps.getNames() : [];
    const nErr = mode === 'create' ? tunnelNameError(name, existing) : '';
    const result = validateRules(readRows());
    renderPreview(name, result.value);

    if (touched) {
      if (mode === 'create') setFieldError(nameInput, nameError, nErr);
      rows().forEach((li, i) => {
        setFieldError(li._r.hostname, li._r.hostError, result.errors[i].hostname);
        setFieldError(li._r.service, li._r.serviceError, result.errors[i].service);
      });
    }
    return { ok: !nErr && result.ok, name, value: result.value, general: result.general };
  }
  const validateSoon = debounce(validate, 150);

  function showFormError(message) {
    setText($('[data-ref="message"]', errorBox), message);
    errorBox.hidden = !message;
  }

  function focusFirstInvalid() {
    const bad = form.querySelector('[aria-invalid="true"]');
    if (bad) bad.focus();
  }

  function reset() {
    touched = false;
    busy = false;
    showFormError('');
    rulesList.replaceChildren();
    nameInput.value = '';
    setFieldError(nameInput, nameError, '');
    autostart.checked = true;
    setLoading(submit, false);
  }

  function openCreate() {
    reset();
    mode = 'create';
    editName = '';
    setText(title, 'Nuevo túnel');
    setText(desc, 'Se crea el túnel en Cloudflare, sus rutas DNS y un contenedor dedicado.');
    nameInput.readOnly = false;
    nameHint.hidden = false;
    autostartField.hidden = false;
    note.hidden = true;
    setText(submitLabel, 'Crear túnel');
    addRow();
    validate();
    modal.open();
  }

  function openEdit(tunnel) {
    reset();
    mode = 'edit';
    editName = tunnel.name;
    setText(title, `Editar rutas de ${tunnel.name}`);
    setText(desc, 'Cambia los hostnames y los servicios a los que apunta este túnel.');
    nameInput.value = tunnel.name;
    nameInput.readOnly = true;
    nameHint.hidden = true;
    autostartField.hidden = true;
    note.hidden = false;
    const live = tunnel.status === 'running' || tunnel.status === 'restarting';
    editSubmitText = live ? 'Guardar y reiniciar' : 'Guardar';
    setText(
      noteText,
      (live
        ? 'El túnel se reiniciará para aplicar los cambios.'
        : 'El túnel no está en marcha: los cambios se aplicarán cuando lo inicies.') +
        ' Los hostnames nuevos crean su ruta DNS; los que quites no se borran de Cloudflare.',
    );
    setText(submitLabel, editSubmitText);
    const rules = Array.isArray(tunnel.ingress) && tunnel.ingress.length ? tunnel.ingress : [{ hostname: '', service: '' }];
    for (const rule of rules) addRow({ hostname: rule.hostname || '', service: rule.service || '' });
    validate();
    modal.open();
  }

  form.addEventListener('input', (e) => {
    if (e.target === nameInput || e.target.closest('.rule')) validateSoon();
  });
  nameInput.addEventListener('blur', () => {
    if (nameInput.value.trim()) touched = true;
    validate();
  });
  addBtn.addEventListener('click', () => addRow(undefined, true));
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    touched = true;
    const v = validate();
    if (!v.ok) {
      showFormError(v.general || 'Corrige los campos marcados en rojo.');
      focusFirstInvalid();
      return;
    }
    showFormError('');
    busy = true;
    setLoading(submit, true);
    setText(submitLabel, mode === 'create' ? 'Creando…' : 'Guardando…');
    const send = (overwriteDns) => {
      const extra = overwriteDns ? { overwriteDns: true } : {};
      if (mode === 'create') {
        return api('/api/tunnels', { method: 'POST', body: { name: v.name, ingress: v.value, autoStart: autostart.checked, ...extra } });
      }
      return api(`/api/tunnels/${encodeURIComponent(editName)}/ingress`, { method: 'PUT', body: { ingress: v.value, ...extra } });
    };
    try {
      let data;
      try {
        data = await send(false);
      } catch (err) {
        // An existing DNS record points elsewhere: only replace it if the user confirms.
        if (!err || err.code !== 'DNS_RECORD_EXISTS') throw err;
        const host = (err.data && err.data.hostname) || 'ese hostname';
        const ok = window.confirm(
          `Ya existe un registro DNS para ${host} que apunta a otro servicio.\n\n` +
            '¿Quieres sobrescribirlo para que apunte a este túnel? El servicio actual dejará de recibir tráfico en ese hostname.',
        );
        if (!ok) throw err;
        data = await send(true);
      }
      busy = false;
      const savedMode = mode;
      modal.close();
      deps.onSaved(v.name, data, savedMode);
    } catch (err) {
      busy = false;
      setLoading(submit, false);
      setText(submitLabel, mode === 'create' ? 'Crear túnel' : editSubmitText);
      showFormError(err.message || 'No se pudo guardar');
      errorBox.focus();
    }
  });

  return { openCreate, openEdit };
}
