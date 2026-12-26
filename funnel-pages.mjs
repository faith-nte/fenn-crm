// Independent text-first page candidates. The archive is never parsed as
// executable HTML here. Only paths present in routes.json are served.
import { forms } from './form-definitions.mjs';
import { services } from './booking-profiles.mjs';
import { escapeHTML, page } from './native-forms.mjs';
import { createHash } from 'node:crypto';
// Exact allowlist for the six branded review paths in the private route inventory.
const reviewPaths = new Set([
  '6f2c60181d59062572af01154b574bdf89c37613e0ef9aa76b1514b0cfda5f79',
  '13efda14041fc05785e1a73fda87e4a2242830f65ace73f15234010bdea06f62',
  'c9c20ba238091f0f6736c10833d205eb4e4ace7d87e4d78238d148fdc059169e',
  '9aaed4f9dbc4b32e3f296d77a41e9f678a3df004cbe7e1698a688ba6976e7109',
  '9b229f98db04a5b834ddd0ff40fa4a8cb2bbc20168237622291aeb39ce03b2e7',
  '2ce326c6ab982b28ed56c880dcbdc57bfdf78c65791de3140cac471b9d1d198b',
]);
const esc = escapeHTML;
const origin = 'https://work.fenn.digital';
const form = (id) => ['/forms/' + id, forms.get(id).title];
const book = (id) => ['/book/' + id, services.get(id)[0]];
const contact = form('contact');
const website = book('website-consultation');
const consult = book('clinician-website-fit-call');
const review = book('local-seo-review');
const demo = book('demo');

export function journey(host, path) {
  switch (host) {
    case 'seo.fenn.digital':
      if (/^\/email-confirmation-page(?:-\d+)*$/.test(path))
        return [
          'Keep in touch',
          'If you have a question about your local search review, contact our team.',
          contact,
        ];
      if (path === '/patient-audit-call')
        return [
          'Discuss your practice',
          'Choose a time to talk about your online presence. Please leave patient information out of the booking.',
          consult,
        ];
      if (path === '/success-watch')
        return [
          'Review your search visibility',
          'Talk through the next steps for your practice with Fenn Digital.',
          review,
        ];
      if (/^\/(?:optin(?:-magnet)?(?:-\d+)?)?$/.test(path))
        return [
          'Get found locally',
          'Find out how people discover your business when they search nearby.',
          form('seo-guide'),
          review,
        ];
      if (
        reviewPaths.has(createHash('sha256').update(path).digest('hex')) ||
        /^\/(?:submit-your-details|home|elementarysmartfunnel)(?:-\d+)*$/.test(path)
      )
        return [
          'Local search review',
          'Tell us about your practice and your goals. We can review how your website and business listing appear in local searches.',
          form('practice-seo'),
          review,
        ];
      break;
    case 'freewebsite.fenn.digital':
      if (['/', '/offer', '/website-designer'].includes(path))
        return [
          'Apply for a free website',
          'Tell us about your business, what you offer and the website you need. We will review your application before any work begins.',
          form('free-website'),
        ];
      if (['/consultation-appointment', '/thank-you'].includes(path))
        return [
          'Plan your website',
          'Choose a time to talk about your project, customers and priorities.',
          website,
        ];
      if (path === '/final-step')
        return [
          'Hosting setup',
          'If you have received your hosting instructions, let us know how you got on. Never send login details.',
          form('hosting-setup'),
          contact,
        ];
      if (path === '/added-to-hosting')
        return [
          'Your website brief',
          'Share the details we need to plan your website.',
          form('strategy'),
          contact,
        ];
      break;
    case 'meet.fenn.digital':
      if (['/home', '/homepage', '/demo'].includes(path))
        return [
          'Meet Fenn Digital',
          'Book a short call to explore how we can help your business.',
          demo,
        ];
      if (path === '/freedom-15-website')
        return ['Website consultation', 'Choose an appointment to discuss your website.', website];
      if (['/sales-feedback', '/leads-feedback'].includes(path))
        return [
          'Share your experience',
          'Tell us what worked well and where we could improve.',
          form('client-feedback'),
        ];
      break;
    case 'leadgen.fenn.digital':
      if (['/', '/leadgen-optin', '/lead-gen-optin'].includes(path))
        return [
          'Turn enquiries into conversations',
          'Tell us how you currently manage new enquiries and what you would like to improve.',
          contact,
        ];
      if (path === '/schedule')
        return [
          'Schedule a call',
          'Pick a time to discuss your enquiry process.',
          book('never-miss-a-call'),
        ];
      if (path === '/call-prep')
        return [
          'Prepare for your call',
          'Bring an example of how you handle a new enquiry. Avoid sharing any customer details. Contact us if you need help.',
          contact,
        ];
      break;
    // HighLevel unsubscribe links do not carry Fenn tokens. Never fake success.
    case 'bye.fenn.digital':
      if(path==='/'||path==='/unsubscribe')return ['Email preferences','Use the form to stop marketing emails from Fenn Digital.',['/unsubscribe','Open email preferences']];
      return null;
  }
  return null;
}
export function renderJourney(host, path, preview = false) {
  const item = journey(host, path);
  if (!item) return null;
  const [title, description, ...links] = item;
  return page(
    title,
    (preview
      ? '<p>Private draft · Review the copy and each destination before switching traffic.</p>'
      : '') +
      '<p>' +
      esc(description) +
      '</p>' +
      links
        .map(
          ([p, label]) =>
            '<a class="cta" href="' +
            (preview && p.startsWith('/forms/') ? '/admin' + p : origin + p) +
            '">' +
            esc(label) +
            '</a>',
        )
        .join(''),
  );
}

export function routeReview(routes) {
  return page(
    'Public route review',
    '<a href="/admin/landing-pages">Archived originals</a> · <a href="/admin/forms">Forms and bookings</a>' +
      Object.entries(routes)
        .map(
          ([host, paths]) =>
            '<h2>' +
            esc(host) +
            '</h2>' +
            Object.keys(paths)
              .map((path) => {
                const item = journey(host, path);
                if (!item) return '<article>' + esc(path) + ' · Hold for source link review</article>';
                const href = '/admin/landing-candidate?' + new URLSearchParams({ host, path });
                return (
                  '<article><a href="' +
                  esc(href) +
                  '">' +
                  esc(path) +
                  '</a><br>' +
                  item
                    .slice(2)
                    .map(
                      ([dest, label]) =>
                        esc(label) +
                        (dest.startsWith('/forms/') && forms.get(dest.slice(7)).hold
                          ? ' · held'
                          : ' · verify destination'),
                    )
                    .join('<br>') +
                  '</article>'
                );
              })
              .join(''),
        )
        .join(''),
  );
}

// Operators must approve each destination separately. No partial host switch.
export function approvedHosts(routes, hosts = '', verified = '') {
  const enabled = new Set(hosts.split(',').filter(Boolean));
  const confirmed = new Set(verified.split(',').filter(Boolean));
  for (const host of enabled) {
    if (!Object.hasOwn(routes, host) || !Object.keys(routes[host]).length)
      throw Error('Unknown or empty host');
    for (const path of Object.keys(routes[host])) {
      const item = journey(host, path);
      if (
        !item ||
        !item
          .slice(2)
          .every(
            ([target]) =>
              confirmed.has(target) &&
              (!target.startsWith('/forms/') || !forms.get(target.slice(7)).hold),
          )
      )
        throw Error('Unverified landing destination');
    }
  }
  return enabled;
}
