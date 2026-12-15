export function formatDeletedAt(deletedAt: string): string {
  return new Date(deletedAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function getReadOnlyNotice({
  isViewer,
  deletedAt,
  github = null,
}: {
  isViewer: boolean;
  deletedAt: string | null;
  github?: { repository: string; path: string } | null;
}): string {
  if (deletedAt) {
    return "This workflow was deleted. It is turned off and no longer runs.";
  }
  if (github) {
    return `This workflow is managed in GitHub at ${github.repository}/${github.path}. Change it with a pull request.`;
  }
  if (isViewer) {
    return "You have view-only access to this organization.";
  }
  return "You're viewing this workflow in read-only mode. Use it as a template to create your own editable copy.";
}
