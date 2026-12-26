# Testing simple approval

This guide is for testers. It explains what changes for each person when a
workspace uses **simple approval**, and lists tests with the result to expect.
No programming knowledge is needed.

## What is simple approval?

Normally, a submitter groups submissions into a **batch**, and the batch must
be approved at every approval level. That is too much work for a small
workspace.

With simple approval, approvers review **each submission on its own**, and
**one approver is enough**. There are no batches.

It is a switch for the whole workspace, and it is **off** at first. With the
switch off, approval works as before.

## Before you start

You need a workspace with:

| What | Why |
|---|---|
| A **superadmin** | Turns the switch on and off |
| A **submitter** | Sends in data |
| Two **approvers** for the submitter's area | To test that one is enough |
| A published **registration form**, assigned to all three | Include one question group that can be repeated |
| A published **monitoring form** that belongs to it | To test visits |

Do not use superadmin accounts to submit data: a superadmin's submissions are
published at once and never need approval.

Use a different browser, or a private window, for each person. After the
switch changes, everybody else must **reload the page** to see it.

## What changes for each person

| Person | Switch off | Switch on |
|---|---|---|
| Submitter | Groups submissions into batches | Nothing to do after submitting. Each submission shows *Pending review* or *Rejected* |
| Approver | Reviews batches, level by level | Reviews submissions one by one or several at once. One approver decides |
| Superadmin | Switches the mode | Also sees every waiting submission, and can delete them |
| Mobile app user | No change | No change in the app |

---

## Part 1: The switch

Sign in as the **superadmin** and open **Settings**.

| # | Do this | Expect |
|---|---|---|
| 1.1 | Look at the page | One row for *Workspace Branding* and one for *Simple approval* |
| 1.2 | Click the switch, then *Cancel* | A message explains the effect. Nothing changes |
| 1.3 | Click the switch, then *Turn on* | "Simple approval is on" |
| 1.4 | Sign in as an approver or submitter | They cannot open Settings, also not by typing the address |

## Part 2: The submitter

The switch is **on**. Sign in as the **submitter**.

| # | Do this | Expect |
|---|---|---|
| 2.1 | Add a submission with the web form | The page does not mention batches. The last button is *Finish and Go to Submissions* |
| 2.2 | Click that button | The submission is listed as *Pending review*. There is no batch button and there are no checkboxes |
| 2.3 | Open the submission, change an answer and save | "Data updated". It is still *Pending review* |
| 2.4 | Add a submission in the mobile app and sync | It is listed as *Pending review* |
| 2.5 | Look for the new submissions in *Manage Data* | They are **not** there yet |
| 2.6 | Delete one submission | The message asks about the submission, not about a batch |

Add at least five submissions, so there is something to review.

## Part 3: The approver

Sign in as an **approver**.

| # | Do this | Expect |
|---|---|---|
| 3.1 | Open the Control Center | The approvals panel shows how many submissions are waiting |
| 3.2 | Open *Approvals* | Two tabs, *Pending* and *Rejected*, each with a number |
| 3.3 | Try the search, form and area filters | The list follows the filters |
| 3.4 | Click a row | The answers appear, including every repeat of a repeated group |
| 3.5 | Change the answer in the **second** repeat, but do not save | *Approve* and *Reject* are disabled for that row |
| 3.6 | Click *Save Edits* | Only the second repeat changed. The buttons work again |
| 3.7 | *Approve* the row | It leaves the list. It is now in *Manage Data*, with the corrected answer |
| 3.8 | *Reject* another row and confirm | It moves to *Rejected* |
| 3.9 | Select several rows and click *Approve selected* | It asks first, then approves all of them |
| 3.10 | Open *Rejected* and approve the row there | It is published. A rejected submission can still be approved |

## Part 4: After a rejection

| # | Do this | Expect |
|---|---|---|
| 4.1 | As approver, reject a submission | The submitter gets **one** email that lists it |
| 4.2 | Reject two submissions of the same submitter together | One email that lists both |
| 4.3 | As submitter, open *Submissions* | The rejected ones are tagged *Rejected* |
| 4.4 | Edit a rejected one and save | The tag changes to *Pending review*, and the approver sees it under *Pending* again |
| 4.5 | As approver, edit a rejected one and save, but do not approve | It **stays** under *Rejected* |

There is no email when a web or mobile submission arrives, or when something is
approved. A spreadsheet upload sends the approvers one email per file.

## Part 5: Two approvers

Sign in as both approvers, in two browsers.

| # | Do this | Expect |
|---|---|---|
| 5.1 | Approver A approves a submission | It also leaves B's list after B reloads. B does not have to approve it |
| 5.2 | Both open the list. A approves a row, then B approves the same row without reloading | B is told that it has already been approved |
| 5.3 | Both open the same row. A changes an answer and saves. B clicks *Approve* without reloading | B is told that somebody changed it, and that they should check it again. It is **not** approved |

## Part 6: Monitoring visits

| # | Do this | Expect |
|---|---|---|
| 6.1 | Have a waiting visit whose registration is also waiting. As approver, approve only the visit | It is refused: the registration must be approved first |
| 6.2 | Select the visit **and** its registration, and approve both | Both are published |

## Part 7: Spreadsheet uploads

Sign in as the **submitter** and use *Bulk Upload*. Always fill in the template
downloaded from that page. For 7.4 and 7.5 you need a submitter in an area that
has no approver.

An upload is handled in the background, so wait a moment and reload.

| # | Do this | Expect |
|---|---|---|
| 7.1 | Upload a file with new rows | Each row is a separate submission in the approver's list. There is no batch. The approvers get one email |
| 7.2 | Upload a changed row of data that is already published | It is tagged *Spreadsheet edit*. Only the changed answers are shown, next to the old ones |
| 7.3 | As approver, approve that edit | The **original** record has the new answer. There is no second record |
| 7.4 | Upload new rows for an area **without** any approver | They are published at once |
| 7.5 | Upload a change for an area **without** any approver | The change waits. The superadmin can approve it |

## Part 8: Turning the switch off

| # | Do this | Expect |
|---|---|---|
| 8.1 | Reject a submission. As superadmin, try to turn the switch off | It is refused. The message says how many are rejected, with a link to them |
| 8.2 | Click the link, then approve or delete them | The *Rejected* tab is empty |
| 8.3 | Turn the switch off | "Simple approval is off" |
| 8.4 | As submitter, reload *Submissions* | Waiting submissions can be selected for a batch again. The tags are gone |
| 8.5 | Create a batch and approve it as before | Works as it did before simple approval |

Decide on waiting *Spreadsheet edits* before turning the switch off. Approved
in a batch, an edit becomes a second record instead of changing the original.
Batches have always worked that way.

## Part 9: Batches that were already open

| # | Do this | Expect |
|---|---|---|
| 9.1 | With the switch **off**, create a batch and do not approve it. Then turn the switch on | Approvers see an extra *Batches* tab under *Approvals* |
| 9.2 | As submitter, open *Submissions* | Two extra tabs: *Batches awaiting approval* and *Approved batches* |
| 9.3 | Approve the batch in the *Batches* tab | It is published. The approver's *Batches* tab is gone |

## Part 10: Correcting an answer inside a batch

An approver can correct an answer in a batch, and must then still click
*Approve*. Saving the correction no longer counts as approving, except in 10.3.
Test this with the switch off.

| # | Do this | Expect |
|---|---|---|
| 10.1 | Switch off. As the approver, open a batch, go to *Raw Data*, correct an answer and save it | The batch stays in *My Pending* |
| 10.2 | Write a note and click *Approve* | The batch leaves the list. When it was the last approver, the data is published with the corrected answer |
| 10.3 | With two approval levels: the lower approver approves, the higher one rejects, and the lower one corrects an answer | The batch goes straight back to the higher approver. The lower approver does not need to click *Approve* again |

Batches that got stuck by this before appear again in the list of the approvers
who decide last.

---

## With the switch on or off

These changes apply in both modes:

- Editing one repeat of a repeated group changes only that repeat.
- A question that was left blank can now be answered while editing.
- *Save Edits* is below the answers.
- Waiting data can be edited only by its submitter, an approver for it, or a
  superadmin.
- Settings shows one row per setting.

## Reporting a problem

Please include:

- the number of the test, for example *5.3*
- who you were signed in as
- whether the switch was on or off
- what you expected, what happened, and a screenshot
