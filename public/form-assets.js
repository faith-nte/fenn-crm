'use strict';
const form = document.querySelector('form');
const button = form.querySelector('button[type=submit]');
const statusText = document.getElementById('upload-status');
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (button.disabled) return;
  button.disabled = true;
  try {
    const files = Array.from(form.querySelectorAll('[data-slot]')).flatMap((el) =>
      Array.from(el.files, (file) => ({ file, slot: Number(el.dataset.slot) })),
    );
    if (
      !files.length ||
      files.length > 5 ||
      files.some(({ file }) => file.size > 10 * 1024 * 1024 || !file.size)
    )
      throw Error();
    statusText.textContent = 'Preparing files…';
    const response = await fetch(location.pathname + '/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: form.elements.namedItem('id').value,
        files: files.map(({ file, slot }) => ({ slot, type: file.type, size: file.size })),
      }),
    });
    if (!response.ok) throw Error();
    const { ticket, posts } = await response.json();
    for (const [i, post] of posts.entries()) {
      statusText.textContent = 'Uploading file ' + (i + 1) + ' of ' + posts.length;
      const data = new FormData();
      for (const [key, value] of Object.entries(post.fields)) data.append(key, value);
      data.append('file', files[i].file, 'upload');
      const result = await fetch(post.url, {
        method: 'POST',
        body: data,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
      if (!result.ok) throw Error();
    }
    const receipt = document.createElement('input');
    receipt.type = 'hidden';
    receipt.name = 'ticket';
    receipt.value = ticket;
    form.append(receipt);
    statusText.textContent = 'Verifying files…';
    HTMLFormElement.prototype.submit.call(form);
  } catch {
    statusText.textContent =
      'Files could not be uploaded. Check the file types, sizes and connection, then try again. Your form has not been submitted.';
    button.disabled = false;
  }
});
