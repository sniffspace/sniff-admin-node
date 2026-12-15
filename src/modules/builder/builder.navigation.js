const partKeys = new Set(['site_header', 'site_footer']);
const allowedSetting =
  /^\{\{(?:SUPPORT_URL|FAQ_URL|BLOG_BASE_URL|FRONTEND_BASE_URL)\}\}(?:\/[\w/?#=&.%-]*)?$/;
const plain = (value, max) =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= max &&
  !/[<>\u0000-\u001f]/.test(value);

/** Checks a menu destination in the same formats the visitor layout can open. */
function validTarget(value) {
  if (!plain(value, 2048) || /[\\\s]/.test(value)) return false;
  if (value.startsWith('/')) return !value.startsWith('//');
  if (allowedSetting.test(value)) return true;
  try {
    const url = new URL(value);
    return (
      ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && Boolean(url.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Reopens a visitor destination in the editor, including its submenu and audience.
 *
 * @param {object} link - A link from the current visitor layout.
 * @returns {object} The editable link document.
 */
function editableLink(link) {
  return {
    label: link.label || link.title,
    target: link.external_url || link.route || link.url,
    ...(link.page ? { page: link.page } : {}),
    ...(link.audience ? { audience: link.audience } : {}),
    ...((link.builder_enabled ?? link.enabled) === false ? { enabled: false } : {}),
    ...(Array.isArray(link.children) ? { children: link.children.map(editableLink) } : {}),
  };
}

/** Builds editable groups from the visitor app's original header or footer, preserving legal-page references. */
function menusOf(layout, key) {
  const groups = [];
  function add(slot, title, links) {
    if (!Array.isArray(links)) return;
    groups.push({
      slot,
      title,
      links: links.map(editableLink),
    });
  }
  if (key === 'site_header') {
    add('primary', 'Main menu', layout.header?.menu_items);
    for (const [i, group] of (layout.mobile_menu?.sections ?? []).entries())
      add('mobile.' + i, group.title, group.links);
  } else if (key === 'site_footer') {
    for (const [i, group] of (layout.footer?.columns ?? []).entries()) {
      add('column.' + i, group.title, group.links);
      add('sub.' + i, group.sub_title, group.sub_links);
    }
    add('legal', 'Legal links', layout.footer?.legal_links);
  }
  return groups;
}

const audiences = new Set(['everyone', 'signed_in', 'signed_out']);
const linkKeys = new Set(['target', 'label', 'enabled', 'page', 'audience', 'children']);

/**
 * Finds an incomplete or invalid link, including its position in a submenu.
 *
 * @param {object[]} links - The links at this level.
 * @param {string} path - The location in the saved document.
 * @param {boolean} publish - Whether a complete destination is required.
 * @param {number} depth - The current nesting level.
 * @returns {string} The first invalid path, or an empty string.
 */
function linkProblem(links, path, publish, depth) {
  if (!Array.isArray(links) || links.length > 60 || (depth > 5 && links.length)) return path;
  for (const [i, link] of links.entries()) {
    const here = path + '.' + i;
    if (!link || typeof link !== 'object' || Object.keys(link).some(key => !linkKeys.has(key)) ||
        !(plain(link.label, 150) || (!publish && link.label === '')) ||
        !(validTarget(link.target) || (!publish && link.target === '')) ||
        (link.page !== undefined && !(typeof link.page === 'string' && /^[a-z0-9_]{1,100}$/.test(link.page))) ||
        (link.enabled !== undefined && typeof link.enabled !== 'boolean') ||
        (link.audience !== undefined && !audiences.has(link.audience))) return here;
    if (link.children !== undefined) {
      const problem = linkProblem(link.children, here + '.children', publish, depth + 1);
      if (problem) return problem;
    }
  }
  return '';
}

/**
 * Checks the optional wording and linked phrase of the shared site announcement.
 *
 * @param {object} notice - The announcement from the header document.
 * @param {boolean} publish - Whether incomplete wording can still be saved.
 * @returns {string} The first invalid field, or an empty string.
 */
function noticeProblem(notice, publish) {
  if (!notice || typeof notice !== 'object' || Array.isArray(notice) ||
      Object.keys(notice).some(key => !['enabled', 'text', 'link_text', 'url'].includes(key)) ||
      typeof notice.enabled !== 'boolean') return 'notice';
  for (const key of ['text', 'link_text']) {
    if (notice[key] !== '' && !plain(notice[key], 300)) return 'notice.' + key;
  }
  const { enabled, text, link_text: phrase, url } = notice;
  if (url !== '' && (!validTarget(url) || /["']/.test(url) || /^http:/i.test(url))) return 'notice.url';
  if (publish && enabled) {
    if (!text.trim()) return 'notice.text';
    if (Boolean(phrase) !== Boolean(url) || (phrase && !text.includes(phrase))) return 'notice.link_text';
  }
  return '';
}

/** Returns the first invalid menu path, or an empty string for a safe draft or publication. */
function menuProblem(groups, part, publish) {
  if (!partKeys.has(part) || !Array.isArray(groups) || groups.length > 32) return 'navigation';
  const slots = new Set();
  const slot =
    part === 'site_header'
      ? /^(primary|mobile\.(?:[0-9]|1[0-5]))$/
      : /^(legal|(?:column|sub)\.(?:[0-9]|1[0-5]))$/;
  for (const [i, group] of groups.entries()) {
    if (
      !group ||
      !slot.test(group.slot) ||
      slots.has(group.slot) ||
      !plain(group.title, 100) ||
      !Array.isArray(group.links) ||
      group.links.length > 60
    )
      return 'navigation.' + i;
    slots.add(group.slot);
    const problem = linkProblem(group.links, 'navigation.' + i + '.links', publish, 0);
    if (problem) return problem;
  }
  return '';
}
/**
 * Validates optional site-wide picture and social address overrides.
 *
 * @param {object} values - The saved settings for this shared part.
 * @param {string[]} keys - Supported destinations.
 * @returns {boolean} Whether every supplied setting has a supported address.
 */
function validSiteUrls(values, keys) {
  return Boolean(values && typeof values === 'object' && !Array.isArray(values) &&
    Object.entries(values).every(([key, url]) => keys.includes(key) &&
      (url === '' || (typeof url === 'string' && /^https:\/\//i.test(url) && !/["']/.test(url) && validTarget(url)))));
}

const footerCopyLimits = Object.freeze({
  tab_explore: 12, tab_host: 12, tab_bookings: 12, tab_chats: 12, tab_profile: 12, tab_login: 12,
  logo_alt: 150, download_label: 150, copyright: 300,
  store_google_eyebrow: 80, store_google_name: 80, store_apple_eyebrow: 80, store_apple_name: 80,
  popular_locations_title: 150, popular_locations_empty: 300, popular_locations_error: 300, popular_locations_loading: 300,
});
const footerSections = { show_store: 'footer_store_links', show_social: 'footer_social_links',
  show_legal: 'footer_legal_links', show_locations: 'footer_popular_locations' };
const switches = new Set([...Object.keys(footerSections), 'show_footer', 'show_logo', 'show_columns', 'show_copyright', 'show_google', 'show_apple']);

/**
 * Reads the current site wording without pinning deployment-specific logo or store addresses.
 * @param {object} layout - The unmodified visitor layout.
 * @returns {object} Footer values for the shared part editor.
 */
function footerDefaults(layout) {
  const values = {};
  for (const key of Object.keys(footerCopyLimits)) {
    const text = key === 'download_label' ? layout.footer?.brand?.download_label : layout.managed_content?.text?.[key]?.value;
    if (typeof text === 'string') values[key] = text;
  }
  for (const [name, key] of Object.entries(footerSections)) values[name] = layout.managed_content?.sections?.[key]?.enabled !== false;
  for (const item of Array.isArray(layout.mobile_bottom_nav) ? layout.mobile_bottom_nav : []) {
    const key = 'tab_' + item?.key;
    if (Object.hasOwn(footerCopyLimits, key) && plain(item?.label, 12)) values[key] = item.label;
    if (item?.key === 'profile' && plain(item.guest_label, 12)) values.tab_login = item.guest_label;
  }
  if (layout.footer?.support_note) values.support = layout.footer.support_note;
  return values;
}

/**
 * Checks footer controls against the same URL and plain text rules as the header.
 * @param {object} settings - Requested footer overrides.
 * @param {boolean} publish - Whether all enabled links must be complete.
 * @returns {string} The first invalid field or an empty string.
 */
function footerProblem(settings, publish) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 'footer_settings';
  for (const [key, value] of Object.entries(settings)) {
    if (switches.has(key) && typeof value === 'boolean') continue;
    if (['google_url', 'apple_url', 'logo'].includes(key) && validSiteUrls({ [key]: value }, [key])) continue;
    if (key === 'support' && !noticeProblem(value, publish)) continue;
    if (Object.hasOwn(footerCopyLimits, key) && (value === '' || plain(value, footerCopyLimits[key]))) {
      const copy = key === 'copyright' ? value.replaceAll('{year}', '') : value;
      if (!/[{}]/.test(copy)) continue;
    }
    return 'footer_settings.' + key;
  }
  return '';
}

module.exports = { footerDefaults, footerProblem, validSiteUrls, partKeys, menusOf, menuProblem, noticeProblem, validTarget };
