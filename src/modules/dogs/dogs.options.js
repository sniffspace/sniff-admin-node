// Values mirror the new app's create_dog screen, stored here for the admin API.
// The admin screen asks this endpoint for them; no screen-only options.
const OPTIONS = Object.freeze({
  gender: [{ value: 'male', label: 'Male' }, { value: 'female', label: 'Female' }],
  status: [{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Inactive' }, { value: 'draft', label: 'Draft' }, { value: 'published', label: 'Published' }],
  suspension: [{ value: '1', label: 'Suspended' }, { value: '0', label: 'Not suspended' }, { value: 'invalid', label: 'Needs review' }],
  vaccination: [{ value: 'current', label: 'Current' }, { value: 'expired', label: 'Expired' }, { value: 'missing', label: 'Missing date' }],
  size: [{ value: 1, label: 'Small' }, { value: 2, label: 'Medium' }, { value: 3, label: 'Intermediate' }, { value: 4, label: 'Large' }, { value: 5, label: 'X-large' }],
  energy: ['Low', 'Medium', 'High'],
  training: ['Basic', 'Intermediate', 'Advanced'],
  behaviour: ['No dogs', 'No other animals', 'Reactive', 'No people', 'Anxious'],
  activities: ['Chase', 'Fetch', 'Agility', 'Frisbee', 'Sniffari', 'Swimming'],
  limits: { name: 15, breed: 22, description: 2000, weight: 200 },
});
module.exports = { OPTIONS };
