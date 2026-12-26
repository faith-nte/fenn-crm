import { assetControls } from './form-assets.mjs';
import { randomUUID } from 'node:crypto';
import { forms } from './form-definitions.mjs';
import { BookingError } from './calendar.mjs';


export const escapeHTML = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const esc = escapeHTML;
export function page(title, content) {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${esc(title)} · Fenn Digital</title><link rel="stylesheet" href="/admin/forms.css"></head>
    <body><main><header><b>F</b> Fenn Digital</header><h1>${esc(title)}</h1>${content}</main></body></html>`;
}

function fieldsOf(form) {
  return form.fields.map((entry, i) => {
    const [label, ...options] = Array.isArray(entry) ? entry : [entry];
    const type =
      label === 'Email *'
        ? 'email'
        : /^(Business )?phone/i.test(label)
          ? 'tel'
          : /brief|message|notes|anything else/i.test(label) || (form.fields.length > 15 && i > 0)
            ? 'textarea'
            : 'text';
    return {
      label,
      options,
      type,
      key: 'f' + i,
      required: label.endsWith('*'),
      max: type === 'textarea' ? 2000 : type === 'tel' ? 30 : 254,
    };
  });
}

const messageChoices = [
  [
    'serviceMessages',
    'I agree to receive service messages about requests, orders, appointments and my account.',
  ],
  [
    'marketingMessages',
    'I agree to receive marketing messages about offers, discounts and new products.',
  ],
];
export function renderForm(form, preview = false) {
  const slug = [...forms].find(([, v]) => v === form)?.[0];
  const fields = fieldsOf(form)
    .map(({ label, options, type, key, required, max }) => {
      const attrs = 'name="' + key + '" ' + (required ? 'required' : '');
      const input = options.length
        ? '<select ' +
          attrs +
          '><option value="">Choose…</option>' +
          options.map((o) => '<option>' + esc(o) + '</option>').join('') +
          '</select>'
        : type === 'textarea'
          ? '<textarea rows="4" ' + attrs + ' maxlength="' + max + '"></textarea>'
          : '<input type="' + type + '" ' + attrs + ' maxlength="' + max + '">';
      return '<label>' + esc(label) + input + '</label>';
    })
    .join('');
  const choices = form.messageChoices
    ? '<fieldset><legend>Optional text messages</legend>' +
      messageChoices
        .map(
          ([name, text]) =>
            '<label class="message-choice"><input type="checkbox" name="' +
            name +
            '" value="yes">' +
            esc(text) +
            '</label>',
        )
        .join('') +
      '<p>Frequency varies. Message and data rates may apply. Reply HELP for help or STOP to opt out.</p></fieldset>'
    : '';
  return page(
    form.title,
    `${preview ? '<p role="status">Private preview · ' + esc(form.hold || 'Responses are disabled here.') + '</p>' : ''}
    <p>Fields marked * are required. Please leave out passwords, payment details and patient information.</p>
    <form method="post"><fieldset ${preview ? 'disabled' : ''}>
    <input type="hidden" name="id" value="${randomUUID()}">${fields}${choices}${assetControls(slug, preview)}
    <p>Fenn Digital will use your answers to handle this request. You will not be subscribed to marketing.</p>
    <button type="submit">Submit form</button></fieldset></form>`,
  );
}


export function formPreview(path) {
 if(path==='/admin/forms')return page('Form previews',
 '<a href="/admin/funnels">Back to funnels</a><p>Private previews. Submissions are disabled.</p>'+
 [...forms].map(([slug,f])=>'<article><a href="/admin/forms/'+slug+'">'+esc(f.title)+'</a></article>').join(''));
 const f=forms.get(path.slice(13));
 if(!f)throw new BookingError(404,'Unknown form.');
 return renderForm(f,true);
}
