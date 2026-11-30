/* global document */
/** Delete confirmation: the user must type the exact tunnel name. */
import { api } from './lib/api.mjs';
import { createModal } from './lib/dialog.mjs';
import { $, h, refs, setLoading, setText } from './lib/dom.mjs';

/** @param {{onDeleted: (name: string, data: object, hostnames: string[]) => void}} deps */
export function createDeleteDialog(deps) {
  const dialog = document.getElementById('delete-dialog');
  const form = document.getElementById('delete-form');
  const r = refs(dialog);
  const input = document.getElementById('delete-confirm');
  const submit = document.getElementById('delete-submit');
  const errorBox = document.getElementById('delete-error');
  const dnsBox = document.getElementById('delete-dns');
  const dnsList = $('[data-ref="hosts"]', dnsBox);
  let target = null;
  let busy = false;

  const modal = createModal(dialog, {
    isBusy: () => busy,
    initialFocus: () => input,
    onClose: () => {
      busy = false;
      target = null;
    },
  });

  const sync = () => {
    submit.disabled = busy || !target || input.value !== target.name;
  };

  function open(tunnel) {
    target = tunnel;
    busy = false;
    input.value = '';
    errorBox.hidden = true;
    setLoading(submit, false);
    setText(r.name, tunnel.name);
    setText(r.name2, tunnel.name);
    const hosts = (tunnel.hostnames && tunnel.hostnames.length ? tunnel.hostnames : (tunnel.ingress || []).map((x) => x.hostname)).filter(Boolean);
    dnsList.replaceChildren(...hosts.map((host) => h('li', { class: 'mono', text: host })));
    dnsBox.hidden = hosts.length === 0;
    sync();
    modal.open();
  }

  input.addEventListener('input', sync);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!target || input.value !== target.name || busy) return;
    const tunnel = target;
    busy = true;
    setLoading(submit, true);
    errorBox.hidden = true;
    try {
      const data = await api(`/api/tunnels/${encodeURIComponent(tunnel.name)}`, { method: 'DELETE', body: { confirm: tunnel.name } });
      busy = false;
      const hosts = Array.from(dnsList.children, (li) => li.textContent);
      modal.close();
      deps.onDeleted(tunnel.name, data, hosts);
    } catch (err) {
      busy = false;
      setLoading(submit, false);
      sync();
      setText($('[data-ref="message"]', errorBox), err.message || 'No se pudo eliminar el túnel');
      errorBox.hidden = false;
    }
  });

  return { open };
}
