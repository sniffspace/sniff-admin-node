// Values mirror the new app's create_dog screen, stored here for the admin API.
// The admin screen asks this endpoint for them; no screen-only options.
const { RESTRICTED_NAME_WORDS, RESTRICTED_NAME_EXCEPT, RESTRICTED_FREE_TEXT_WORDS } = require('../customers/customers.edit');

const OPTIONS = Object.freeze({
  /* The status on each dog's badge (dogs.queries STATE_SQL), worded as the admin shows it. */
  state: [{ value: 'active', label: 'Active' }, { value: 'vaccination', label: 'Vaccination expired' }, { value: 'suspended', label: 'Suspended' },
    // A switched-off dog is "Deactivated", the word (and grey) of a switched-off customer or admin and of the
    // dog page's Deactivate button, so one word has one colour on every screen (owner, 3 Dec 2026).
    { value: 'review', label: 'Needs review' }, { value: 'inactive', label: 'Deactivated' }, { value: 'draft', label: 'Draft' }],
  gender: [{ value: 'male', label: 'Male' }, { value: 'female', label: 'Female' }],
  status: [{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Deactivated' }, { value: 'draft', label: 'Draft' }, { value: 'published', label: 'Published' }],
  suspension: [{ value: '1', label: 'Suspended' }, { value: '0', label: 'Not suspended' }, { value: 'invalid', label: 'Needs review' }],
  vaccination: [{ value: 'current', label: 'Current' }, { value: 'expired', label: 'Expired' }, { value: 'missing', label: 'Missing date' }],
  size: [{ value: 1, label: 'Small' }, { value: 2, label: 'Medium' }, { value: 3, label: 'Intermediate' }, { value: 4, label: 'Large' }, { value: 5, label: 'X-large' }],
  energy: ['Low', 'Medium', 'High'],
  training: ['Basic', 'Intermediate', 'Advanced'],
  behaviour: ['No dogs', 'No other animals', 'Reactive', 'No people', 'Anxious'],
  activities: ['Chase', 'Fetch', 'Agility', 'Frisbee', 'Sniffari', 'Swimming'],
  /* The app form's limits (create-dog.json + sniff-node createDogSchema): most and fewest characters, heaviest weight. */
  limits: { name: 15, breed: 22, description: 2000, weight: 200, breed_min: 3, description_min: 6 },
  /* The blocked words the server refuses (the app's lists, word for word - owner, 3 Dec 2026), so the form can say so
     under the field before sending. The server still checks every save itself. */
  blocked_words: {
    name: [...RESTRICTED_NAME_WORDS].filter((word) => !RESTRICTED_NAME_EXCEPT.has(word)),
    free_text: [...RESTRICTED_FREE_TEXT_WORDS],
  },
});
module.exports = { OPTIONS };
