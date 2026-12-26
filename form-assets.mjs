const website = [
  'Homepage photo',
  'About page photo',
  'Services photo',
  'Contact page photo',
  'Additional photo or PDF',
];
export const assetGroups = new Map([
  ['strategy', website],
  ['freedom', website],
  ['seo-intake', ['Clinic or team photos']],
]);
export function assetControls(slug, preview) {
  const labels = assetGroups.get(slug);
  if (!labels) return '';
  return (
    '<fieldset><legend>Files</legend><p>Upload only authorised files. Do not include patient information. Maximum 10 MB each.</p>' +
    labels
      .map(
        (label, i) =>
          '<label>' +
          label +
          (i === 0 ? ' *' : '') +
          '<input type="file" data-slot="' +
          i +
          '" accept="image/jpeg,image/png' +
          (i === 4 ? ',application/pdf' : '') +
          '" ' +
          (slug === 'seo-intake' ? 'multiple' : '') +
          (i === 0 ? ' required' : '') +
          '></label>',
      )
      .join('') +
    '</fieldset><p role="status" id="upload-status"></p>' +
    (preview
      ? ''
      : '<noscript>Please enable JavaScript to upload files.</noscript><script src="/form-assets.js" defer></script>')
  );
}
