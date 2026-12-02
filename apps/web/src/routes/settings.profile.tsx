import { createFileRoute } from '@tanstack/react-router';

import { ProfileSettingsPage } from '#src/components/profile/profile-settings-page.js';

export const Route = createFileRoute('/settings/profile')({
  component: ProfileSettingsPage,
});
