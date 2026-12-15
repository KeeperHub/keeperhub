---
title: "Review Workflow Changes in GitHub"
description: "Keep workflows as code in a GitHub repository connected to KeeperHub: every pull request shows what will change, and merging applies it, without Terraform."
---

# Review Workflow Changes in GitHub

This is the way to keep workflows as code without Terraform. Your workflows live as JSON files in
a GitHub repository connected to your organization. Every pull request gets a check that shows
what will change in KeeperHub, and merging the pull request applies it. You need nothing else: no
API keys, CI jobs or state files.

Use it when you want to:

- review every workflow change in a pull request before it reaches KeeperHub
- keep a history of who changed what, and roll back with git
- stop workflows from being changed outside the review process

If you already manage infrastructure with Terraform or OpenTofu, run the KeeperHub provider in
GitHub Actions instead; [Manage Workflows with Terraform](/guides/terraform#review-changes-in-github)
compares the two ways.

## Connect a Repository

Only owners and admins of the organization can connect GitHub, and the connection belongs to that
organization alone.

1. In KeeperHub, open **Settings** and go to **GitHub**, under Developer.
2. Select **Connect GitHub**. GitHub asks you to install the KeeperHub app on your account or
   organization. Give it access to the repository that will hold your workflows.
3. Back in KeeperHub, pick the repository, the branch to apply from (the default branch if you
   leave it empty) and the folder that holds the workflow files (`keeperhub` by default).
4. Select **Sync now** to apply what the folder holds today.

The app reads the repository's files and writes checks on its commits. It does not push to the
repository.

## The Workflow Files

Each `.json` file in the folder, including files in subfolders, is one workflow. Its path inside
the folder, without `.json`, is the workflow's key. For example, with the folder `keeperhub`:

| File | Workflow key |
|---|---|
| `keeperhub/rebalance.json` | `rebalance` |
| `keeperhub/treasury/sweep.json` | `treasury/sweep` |

Keys use lower case letters, digits, `.`, `_`, `-` and `/`, up to 128 characters.

The quickest way to write a file is to build the workflow in the editor, export it with
**Export workflow as JSON** in the toolbar, and commit the exported file. You can also write the
file yourself:

```json
{
  "name": "Treasury sweep",
  "description": "Moves idle funds to the vault every hour.",
  "enabled": true,
  "nodes": [],
  "edges": []
}
```

`name`, `nodes` and `edges` are required. `description`, `enabled`, `projectId` and `tagId` are
optional; when a file leaves one out, the workflow keeps the value it has in KeeperHub, and a new
workflow starts turned off. Node positions in the file are kept, but moving a node never counts as
a change.

## Pull Requests

Every pull request into the connected branch gets a **KeeperHub plan** check. It lists each
workflow file and what merging would do:

- **Create**: a new workflow with that key
- **Update**: the workflow with that key changes
- **No change**: the file matches the workflow
- **Disable**: the file was removed, so its workflow will be turned off
- **Invalid**: the file cannot be applied, with the reason, such as an unknown action or a missing
  field

The check fails when any file is invalid, so you can require it before merging in your branch
protection settings. A file whose key matches a workflow created in the app shows a note: merging
hands that workflow over to the repository.

## Merging

When a pull request merges, or anything else is pushed to the connected branch, KeeperHub applies
the folder and posts a **KeeperHub sync** check on that commit with the result.

- Files are saved by key, with the same checks as any other save. A file that fails them is
  reported and its workflow is left as it was; the other files are still applied.
- Applying the same commit again changes nothing.
- A removed file turns its workflow off. The workflow is not deleted, keeps its run history, and
  can be edited in KeeperHub again.

**Settings**, **GitHub** shows the last sync, its commit and any files that failed.

## Editing Workflows from the Repository

A workflow that comes from the repository shows **Managed in GitHub** in the editor, with the
file it comes from. Change it with a pull request: saves from the editor, the API, the CLI and MCP
are refused. Turning it on or off still works from KeeperHub, so you can stop a workflow without
waiting for a merge. A later file that sets `enabled` turns it back to what the file says.

## Disconnecting

**Settings**, **GitHub**, **Disconnect** removes the connection. Workflows stay as they are and
can be edited in KeeperHub again. To remove the app's access to the repository, uninstall the
KeeperHub app in your GitHub settings; uninstalling it also disconnects KeeperHub.

## Limits

- One repository per organization.
- Up to 200 workflow files in the folder.
- Each file can be as large as a workflow saved any other way.
