.. raw:: html

    <style>
      .bolditalic {font-style: italic; font-weight: 700;}
      .heading {font-size: 34px; font-weight: 700;}
    </style>

.. role:: heading

:heading:`Mobile App`

.. role:: bolditalic
  :class: bolditalic


This chapter is a step-by-step guide for **enumerators** — the field staff who collect
data on an Android phone or tablet — and for the supervisors who set them up. Follow the
sections in order the first time. After that you will mostly repeat
:ref:`Registration<mobile_registration>`, :ref:`Monitoring<mobile_monitoring>` and
:ref:`Syncing<mobile_sync>` every working day.

.. important::
    **The app is built for offline data collection.** After the first login and one sync,
    everything you need — your forms, lookup lists and the datapoints assigned to you — is
    stored on the device, so you can register datapoints, record monitoring visits, take
    photos and save drafts **with no internet connection at all**. Your work is kept safely
    on the phone and uploaded later, automatically or when you tap
    :ref:`Sync<mobile_sync>`, the moment a connection is available. Only the very first
    login and the periodic sync need a network; the day-to-day collecting does not.


.. _mobile_forms_concept:

Registration and Monitoring
---------------------------

The whole app is built around one idea: **you register a thing once, then you visit it
again and again over time.**

**A registration form** creates a brand-new *datapoint*. A datapoint is the thing you
collect data about — a water scheme, a school, a household, a borehole. Registration is
the first-ever questionnaire filled in for that thing, and it asks for the permanent
facts: name, GPS location, owner, type, year built.

**A monitoring form** adds a new visit to a datapoint that **already exists**. It asks
the questions that change over time: is it working today, what is the water quality
reading, how many people used it, is the pump broken.

A monitoring form is always attached to a registration datapoint. You cannot fill one in
on its own — you first choose *which* registered thing you are visiting, and then the
form opens.

.. list-table::
   :header-rows: 1
   :widths: 20 40 40

   * -
     - Registration
     - Monitoring
   * - Purpose
     - Create a new datapoint
     - Record a new visit to an existing datapoint
   * - How often
     - Once per thing, ever
     - Many times — monthly, quarterly, yearly
   * - Where you start it
     - Home screen → the form → :bolditalic:`New Submission`
     - Home screen → the registration form → tap the datapoint → :bolditalic:`Monitoring Forms`
   * - Needs an existing datapoint?
     - No
     - Yes — it must already be on the phone
   * - Typical questions
     - Name, GPS, type, owner
     - Condition today, readings, number of users, photos

**A worked example.** In January you visit *Nasinu Borehole 4* for the first time. It is
not in the system, so you fill in the **registration form**. In April you go back and
fill in a **monitoring form** on that same borehole. In July, another monitoring form.
One registration, many monitoring visits.

.. important::
    A monitoring form needs the registration datapoint to be **on the phone**. It gets
    there either because you registered it yourself on this device, or because you
    pressed :bolditalic:`Sync Datapoint` and the app downloaded it from the server. This
    is the most common reason a new enumerator cannot find the datapoint they want to
    monitor: they have not synced yet. See :ref:`Syncing Datapoints<mobile_sync>`.


Downloading and installing the app
-----------------------------------

The |app_name| mobile app is designed for Android devices (there is no iOS version). It is **not** distributed through the Google Play Store or Apple App Store. Instead, you download the installer package (``.apk``) directly from your MIS server.

There are two ways to get the app:

**Method 1: From the Web Platform (Logged-in Users)**
1. In the left navigation sidebar of the |app_name| web interface (at the bottom near Documentation), click **Download App** (Android icon).
2. A popup modal will appear displaying:

   - A **QR Code** that you can scan directly using your phone's camera.
   - The direct download link to ``https://<your-server-url>/app``.

3. Scan the QR code or click the link on your mobile device to download the installer (``.apk``).

**Method 2: Directly on your Android Device**
1. On the Android device, open a mobile web browser (e.g. Chrome) and go to your MIS address followed by **/app**, for example ``https://your-server.example.org/app``.
2. This immediately downloads the installer file (an ``.apk``).

**Installation Steps:**
1. Tap the downloaded ``.apk`` file on your phone.
2. Android will prompt you to **allow installation from this source**. Switch the permission on, go back, and tap :bolditalic:`Install`.
3. Tap :bolditalic:`Open`, or launch the app from your app drawer.

.. note::
    - If ``/app`` shows an error instead of downloading, the installer APK has not been uploaded to your server yet. Contact your system administrator to upload the mobile APK package.


Getting your passcode
---------------------

You do not log in with an email and password. You log in with a **passcode**.

The passcode is more than a password: it carries your whole work assignment — **which
forms** you may fill in, and **which administrative areas** your data is filed under.
That is why it is also called a *mobile assignment*.

**Ask your supervisor** for "my mobile assignment passcode". It is about 8 characters
long. Tell them which forms and which area you need, because they set that up at the same
time.

**Or create it yourself**, if you can log in to the web platform and your account may
manage mobile assignments. The full supervisor-side procedure — including how to expand a
row to read and copy the passcode — is documented under
:ref:`Mobile Assignment<mobile_assignment>`.

Two things are worth knowing when you create one:

* You do not choose the passcode. The system generates it when you save, and it stays
  visible on the assignment afterwards.
* When you tick a **monitoring form**, its **registration form** is ticked automatically.
  Monitoring cannot exist without registration.

.. warning::
    Keep your passcode private. Anyone who has it can submit data as you, from any device.


.. _mobileauth:

Authentication
--------------

Authentication is the first step to accessing the mobile application. This app uses an
authentication method with a passcode :code:`passcode` obtained from the
:ref:`mobile assignment<mobile_assignment>`.

1. Press the :bolditalic:`Get started` button to begin using the application.

.. image:: ../assets/mobile-auth-1.jpeg
    :alt: Mobile Get started screen
    :width: 50%

The :bolditalic:`Input Server URL` box only appears when the app has no server address yet —
on a fresh install that was not pre-configured. When it appears, type the address of your MIS
server and press :bolditalic:`Get started`. If no box appears, the app already has a server
address (built into this build or saved from a previous login), so just press
:bolditalic:`Get started`.

.. image:: ../assets/mobile-auth-2.jpeg
    :alt: Mobile Input Server URL screen
    :width: 50%

2. Enter the passcode correctly. If you are unsure, tap **the eye icon to view the
   passcode**. The screen reminds you that **the passcode is case sensitive**. Then tap the
   **Log in** button once you are confident.

.. image:: ../assets/mobile-login-passcode.jpeg
    :alt: Mobile passcode login screen
    :width: 50%

.. note::
    The **app version** is shown just below the passcode box. Have it ready when you
    report a problem.

3. If successful, you will be redirected to the application's main menu, **Form Lists**.

.. image:: ../assets/mobile-home-form-list.jpeg
    :alt: Mobile Form Lists home screen
    :width: 50%

**What the app does at this moment** (you need internet here): it checks the passcode
against the server, downloads every form in your assignment, downloads the lookup lists
those forms need — administrative areas, organisations and entity lists — and stores all
of it inside the phone. From this point on the app works with no signal.

If you see *"Invalid enumerator passcode"*, the code is wrong or was deleted. If you see
*"No connection"*, you are offline — the **first** login must be done online.


.. _mobile_dashboard:

Home overview
-------------

The home screen is called **Form Lists**. Each form is shown as a card carrying the form
**Version**, a **Total datapoints on device** count, and three running counts:

* **Draft** — unfinished submissions saved on this phone.
* **Pending sync** — completed submissions still waiting to reach the server.
* **Synced** — already delivered to the server.

A form that has monitoring sub-forms also shows a **sub-forms** row you can expand.

Besides that, you can also do three things here:

1. Easily search for the questionnaire you want.

.. image:: ../assets/mobile-home-search.jpeg
    :alt: Mobile search forms
    :width: 50%

2. Open the **Profile** page (the person icon, top-right) to see the current user and to
   log out. See :ref:`Profile<mobile_profile>`.

3. Open **Settings** (the gear tab at the bottom) to customise the app. See
   :ref:`Settings<mobile_settings>`.

.. image:: ../assets/mobile-home-settings.jpeg
    :alt: Mobile Settings menu
    :width: 50%

The blue circular **sync button** (bottom-right) pulls the latest data from the server; see
:ref:`Syncing Datapoints<mobile_sync>`.

At the very bottom, a coloured bar appears while the app is working:

.. list-table::
   :header-rows: 1
   :widths: 35 65

   * - Bar
     - Meaning
   * - Red — *"You're offline…"*
     - No internet. You can still collect data; it will sync later.
   * - Blue — *"Uploading submissions…"*
     - Your completed forms are being sent to the server.
   * - Blue — *"Downloading datapoints… 40%"*
     - Existing datapoints are being pulled from the server.
   * - Green — *"Done!"*
     - Sync finished successfully. Disappears after a few seconds.
   * - Red — *"Unable to sync. Please try again."*
     - Something failed. See :ref:`Troubleshooting<mobile_troubleshooting>`.


.. _mobile_profile:

Profile and logging out
-----------------------

Tap the **person icon** in the top-right of the home screen to open **Profile**. It shows
the account this device is signed in as:

* **User** — your username.
* **Passcode** — the passcode this device is logged in with. Long-press it to copy. This
  is useful when several users share the same name and you need to tell them apart.
* **Synced** — when this device last synced with the server.
* **Sync on WiFi only** — whether background sync waits for Wi-Fi.
* **Server** — the address of your MIS server.

.. image:: ../assets/mobile-profile.jpeg
    :alt: Mobile Profile page
    :width: 50%

**Logging out.** Tap the red :bolditalic:`Logout` button at the bottom of the page, then
confirm with :bolditalic:`Logout` in the dialog.

.. image:: ../assets/mobile-profile-logout.jpeg
    :alt: Mobile logout confirmation
    :width: 50%

.. warning::
    Logging out **erases all data on this device** — users, forms and datapoints,
    including anything not yet synced — and cannot be undone. Always
    :ref:`sync<mobile_sync>` your work first. Afterwards you return to the
    :bolditalic:`Get started` screen and must sign in again with your passcode.


.. _mobile_sync:

Syncing Datapoints
------------------

.. note::
    This will ensure that your app has the most up-to-date information and data from the
    server.

Syncing datapoints is a feature that pulls data from the server to the mobile app. During
this process, you will get the following:

* Re-fetching forms
* Re-downloading administration, organisations and entities data
* Getting all registration submissions

.. important::
    **Do this while you still have internet, before you travel.** Without it, the
    :bolditalic:`Monitoring Forms` list will be empty for any datapoint you did not create
    yourself, and you will not be able to do your monitoring visits.

To sync data with the server, follow these steps:

1. Tap the blue circular **sync button** (bottom-right of the Form Lists screen). Wait until
   the process is finished. While it runs, the button shows a spinner, a blue
   :bolditalic:`Downloading datapoints…` bar appears at the bottom, and the form-card counts
   climb as data arrives.

.. image:: ../assets/mobile-home-registration-syncing.jpeg
    :alt: Mobile sync in progress
    :width: 50%

The first sync can take a while, because every existing datapoint in your area is
downloaded. Later syncs are much faster — only what changed since your last sync is
fetched.


Submission
----------

.. _mobile_registration:

============
Registration
============

A registration submission is the initial datapoint submission that undergoes an approval
process and is created by users with aligned administrative access rights.

1. On the home screen, tap the **registration form** you need.
2. You now see the datapoints already collected with that form, with filter chips
   (**All / Draft / Pending sync / Synced**) and a sort control at the top. Check the list
   first: **if the thing you are about to register is already there, do not register it
   again** — do a :ref:`monitoring submission<mobile_monitoring>` instead.

.. image:: ../assets/mobile-exit-save-draft-1.jpeg
    :alt: Mobile datapoint list with New Submission
    :width: 50%

3. Tap the :bolditalic:`New Submission` button, fill in the questionnaire, and tap
   :bolditalic:`Submit`.

.. image:: ../assets/mobile-form.jpeg
    :alt: Mobile form filling
    :width: 50%

While filling in the form:

* Questions marked with a red asterisk (**\***) are required.
* Use :bolditalic:`Next` and :bolditalic:`Back` to move between sections. The
  :bolditalic:`Step x of y` counter shows where you are; tap the round **list button** in
  the centre to jump straight to any question group. Each group shows a completion count
  (for example **2/4**).
* A monitoring form shows the **Last reported value** under each question, carried over from
  the previous visit.
* For a GPS question, tap :bolditalic:`Use current location` and wait for the reading to
  settle. If it reports *Accuracy: Low Precision*, go outdoors and wait a few seconds
  longer.
* For a photo question, tap :bolditalic:`Use Camera` or pick from the gallery. The photo
  stays on the phone until you sync.
* For a signature question, sign in the box; tap :bolditalic:`Change Signature` to redo it.

.. image:: ../assets/mobile-form-group-list.jpeg
    :alt: Mobile question-group list
    :width: 50%

.. image:: ../assets/mobile-form-final-1-submit.jpeg
    :alt: Mobile signature and final group
    :width: 50%

.. _mobile_monitoring:

==========
Monitoring
==========

A monitoring submission records a follow-up visit against a datapoint that already exists on
the server. Monitoring forms only appear once that datapoint has been downloaded by a
:ref:`sync<mobile_sync>`, and the submission undergoes an approval process similar to a
registration submission.

Tapping a datapoint opens its **detail screen**. This is where monitoring starts, and it has
two sections:

* :bolditalic:`Datapoint` — a :bolditalic:`View details` row (*See every answer in this
  datapoint*). Tap it to review the recorded answers and confirm you are at the right place
  before you add a visit.
* :bolditalic:`Monitoring Forms` — one card per monitoring form attached to this datapoint.
  Each card shows the form name, its :bolditalic:`Version`, and three counts for this
  datapoint:

  * :bolditalic:`Submitted` — monitoring visits recorded so far.
  * :bolditalic:`Draft` — visits saved but not yet submitted. These stay on the phone only
    and are **not** synced to the server until you open and submit them.
  * :bolditalic:`Synced` — visits that have reached the server.

.. image:: ../assets/mobile-monitoring-forms.jpeg
    :alt: Datapoint detail screen with View details and the Monitoring Forms list
    :width: 50%

To record a visit:

1. On the home screen, tap the **registration form** the datapoint belongs to. (Yes — you
   start from the *registration* form. That is where the datapoints live.)
2. Find the datapoint you are visiting. The search box at the top searches by datapoint
   name.

.. image:: ../assets/mobile-data-search.jpeg
    :alt: Mobile monitoring datapoint search
    :width: 50%

3. Tap the datapoint to open the detail screen shown above.
4. Tap the monitoring form you need, then :bolditalic:`New Submission`.

Some answers are **pre-filled** from the registration — name, location, and other fields
that do not change. Check them, correct them if reality has changed, fill in the rest, and
tap :bolditalic:`Submit`.

.. note::
    **The datapoint is not in the list?** Three usual reasons: you have not
    :ref:`synced<mobile_sync>`; the datapoint is outside the area assigned to your
    passcode; or it was never registered — in which case do a registration first.

==============================
Save, Exit and Sync Submission
==============================

During the form-filling process, the mobile app also assists the user in exiting the
questionnaire with the following options:

* Select :bolditalic:`Exit without saving` to exit the questionnaire without saving the
  current progress. A dialog asks *"Are you sure want to exit form submission?"* — confirm
  with **Exit** or go back with **Cancel**.

.. image:: ../assets/mobile-exit.jpeg
    :alt: Mobile exit without saving
    :width: 50%

* Select :bolditalic:`Save as Draft` to keep your progress. The draft then appears in the
  datapoint list with a brown **pencil** icon; tap the **Draft** filter chip at the top to
  show only drafts, then tap the draft to continue it. *Swipe a draft right* for more
  actions.

.. image:: ../assets/mobile-exit-save.jpeg
    :alt: Mobile leave submission sheet
    :width: 50%

.. image:: ../assets/mobile-exit-save-draft-selected-2.jpeg
    :alt: Mobile drafts filtered in the datapoint list
    :width: 50%

.. note::
    In older versions of the app these options were labelled :bolditalic:`Save and Exit` and
    :bolditalic:`Exit without saving`. They do the same thing. Drafts are not counted as
    collected data and do not enter the approval process until you finish them and tap
    :bolditalic:`Submit`. A draft is kept **only on this phone** — it is never synced to the
    server, so it is lost if the phone is damaged, reset, or you log out. Submit it to make it
    safe.

Before submitting, tap the central **list button** to check every group is complete — each
group shows a completion count (for example **2/4**) — then review your answers on the
**Overview** screen and tap :bolditalic:`Submit`.

.. image:: ../assets/mobile-form-final-2-overview.jpeg
    :alt: Mobile review overview before submit
    :width: 50%

Completed submissions sync automatically according to your sync-interval setting. A
submission waiting to be sent carries an **orange clock icon** and is counted under
**Pending sync**; once it reaches the server the icon becomes a **green tick**, the
**Synced** count goes up, and a *"Sync submission completed"* notification appears.

.. image:: ../assets/mobile-form-final-3-syncing.jpeg
    :alt: Mobile submission pending sync
    :width: 50%

.. image:: ../assets/mobile-form-final-4-synced.jpeg
    :alt: Mobile submission synced
    :width: 50%

If automatic synchronization fails for any reason, or you simply want to send your work
now, go back to the Form Lists screen and tap the blue **sync button**.


.. _mobile_sync_detail:

What happens when you press Sync
--------------------------------

Everything you collect stays **on the phone** until it is synced. Syncing is the moment
your work reaches the office. It happens in two ways:

* **Automatically**, in the background on a timer — by default about once an hour,
  adjustable in :ref:`Settings<mobile_settings>`. If *Sync Wifi* is on, it waits for
  Wi-Fi.
* **Manually**, when you tap :bolditalic:`Sync Datapoint` on the home screen. That is the
  only manual sync button; there is nothing to press inside a form.

Sync goes **both ways** — it pushes your work up and pulls other people's work down.

**1. Your completed submissions are uploaded.** The bar reads *"Uploading submissions…"*.
The app takes your submitted-but-not-yet-synced forms in batches and, for each one,
uploads the photos, attachments and signatures first, then sends the answers with those
file locations swapped in. On success the submission is marked with a green tick and the
local copies of the uploaded photos are deleted to free up storage.

.. note::
    Each submission carries a unique key, so if the connection drops and the app retries,
    the server recognises the repeat and stores the submission **once**, not twice. If one
    submission fails it goes back in the queue and is retried on the next sync — the
    others still go through. Nothing is silently discarded.

.. important::
    **Drafts are *not* synced.** A draft is only ever stored on this phone — it is **never**
    uploaded to the server. Sync uploads completed submissions only. A draft stays on the
    device until you reopen it and tap :bolditalic:`Submit`, and only then does it become a
    submission that syncs. Because a draft lives on the phone alone, it is lost if the phone
    is damaged, reset, or you log out.

**2. Your forms and lookup lists are refreshed.** The app re-checks your passcode with the
server, downloads new or updated forms, removes forms that were taken off your assignment,
and re-downloads the administrative, organisation and entity lists so your dropdowns stay
current.

**3. Existing datapoints are downloaded.** The bar reads *"Downloading datapoints… 60%"*.
The app fetches the registration datapoints for your assigned area — **these are the
datapoints you will be able to monitor** — along with the monitoring visits and the photos
and files already recorded against them, so the full history is available offline. Only what
is new or changed since your last sync is downloaded. See
:ref:`Monitoring history and offline photos<mobile_offline_data>`.

.. note::
    Two safety rules apply to the download. A datapoint on your phone that has unsent
    changes is **never** overwritten by the server copy — your unsynced work always wins.
    And an interrupted download **resumes** where it stopped instead of starting over.

**4. Finish.** The bar turns green — *"Done!"* — a notification confirms the sync, and the
**Synced** count on each form card goes up.

If the bar turns red (*"Unable to sync. Please try again."*), nothing has been deleted.
The failed items stay in the queue and are retried on the next automatic or manual sync.


.. _mobile_offline_data:

Monitoring history and offline photos
-------------------------------------

Earlier versions brought down only the **registration** datapoints you needed in order to
start a monitoring visit. The app now also brings down the **monitoring submissions** other
people have already made against those datapoints, together with the **photos and files**
attached to them. The result: in the field, with no signal, you can open a datapoint and
read its full history — every past visit and every photo — not just its registration
details.

This happens as part of the normal :ref:`sync<mobile_sync_detail>`; you do not have to do
anything special. The sections below only matter when you want to **watch** the download or
**control** how much is pulled onto the phone.

**On the home screen during a download.** Each form card gains a
:bolditalic:`Total datapoints on device` line, counting everything stored locally for that
form, and its **sub-forms** row carries a green :bolditalic:`… Synced` badge summarising the
monitoring records held against it. While the download runs, these counts climb, a spinner
turns on the sync button, and the blue :bolditalic:`Downloading datapoints…` bar sits at the
bottom of the screen.

.. image:: ../assets/mobile-monitoring-sync-1.jpeg
    :alt: Home screen while monitoring datapoints and photos download
    :width: 50%

Photos and files are heavy, so the app lets you decide when they come down. Open
:bolditalic:`Settings` from the bottom bar and tap :bolditalic:`Offline data`.

.. image:: ../assets/mobile-monitoring-sync-offline-data-2.jpeg
    :alt: Settings menu with the Offline data entry
    :width: 50%

The :bolditalic:`Offline data` page has one switch and one button.

.. image:: ../assets/mobile-monitoring-sync-offline-data-3.jpeg
    :alt: Offline data settings page
    :width: 50%

* :bolditalic:`Download media while syncing` — when **on** (the default), photos and files
  are fetched automatically as part of every sync, so your offline copy is always complete.
  Turn it **off** to keep syncs light and fast — useful on a weak or metered connection — and
  fetch the media yourself later.
* :bolditalic:`N photos & files to download` — how many attachments are still missing from
  this device. The line beneath it, :bolditalic:`N not available on the server`, counts
  attachments that can never be fetched because the server no longer holds the original file;
  these are skipped, not retried.
* :bolditalic:`Download now` — fetches all the pending photos and files immediately, in one
  go, whatever the switch is set to. Use it when you reach Wi-Fi before heading out. It is
  disabled while the phone is offline.

.. important::
    With :bolditalic:`Download media while syncing` **off**, a datapoint's photos are *not*
    stored on the phone. The app can still show them, but only by streaming from the server,
    so they appear **only while you are online**. Before you travel out of signal, either
    leave the switch on or tap :bolditalic:`Download now` while you still have a connection.


Where your data goes on the server
----------------------------------

Once a submission reaches the server:

* It is filed under the administrative area attached to your passcode (or the area chosen
  in the form, if the form asks for one), and recorded under your name as submitter.
* If the form has an :doc:`approval workflow<approval>`, the submission becomes
  **pending**. A supervisor approves it, or rejects it with a comment. Only once approved
  does it become official data.
* If the form has no approvers, it becomes data straight away.

.. warning::
    Your phone is **not** told the approval result. On the device, a green tick means
    *"delivered to the server"* — not *"approved"*. If a submission is rejected, your
    supervisor will contact you directly.

Approved data appears on the web platform under :doc:`Data Management<dataManagement>`,
feeds the dashboards, and can be exported to Excel from the Downloads page.


.. _mobile_settings:

Settings
--------

Open **Settings** from the gear (**Settings**) tab at the bottom of the home screen. The
**Application** list holds Advanced Settings, Geolocation Settings, Image Quality, Language,
:ref:`Offline data<mobile_offline_data>`, Appearance and About.

=================
Advanced Settings
=================

These settings allow you to customize your sync preferences with the following options:

* **Server URL**: The address of your MIS server. Shown for reference; not editable here.
* **Passcode**: The passcode this device is logged in with. Useful if you have forgotten
  it — treat this screen as sensitive.
* **Sync Interval**: The duration needed to sync submitted submissions to the server,
  measured in seconds.
* **Sync Wifi**: A switch to enable syncing of submitted submissions to the server only
  when using a Wi-Fi network.

.. image:: ../assets/mobile-settings-advanced.jpeg
    :alt: Mobile advanced settings
    :width: 50%

====================
Geolocation Settings
====================

.. note::
    Adjust these settings according to your specific needs to balance between accuracy and
    performance.

These settings allow you to customize your geolocation preferences with the following
options:

* **Threshold**: The maximum acceptable GPS error distance, in metres.
* **Accuracy Level**: The desired level of GPS accuracy. Higher accuracy reduces the risk
  of errors but may increase the time required to obtain a GPS fix.
* **Geolocation Timeout**: The maximum amount of time allowed to obtain a GPS value, in
  seconds.

.. image:: ../assets/mobile-settings-geolocation.jpeg
    :alt: Mobile geolocation settings
    :width: 50%

=====================
Image Quality
=====================

* **Compression Level**: How much photos are shrunk before upload. Higher compression means
  smaller files and faster syncing over a weak connection, at the cost of detail.
* **Save photos to gallery**: When enabled, photos captured in a form are also saved to the
  device's gallery.

.. image:: ../assets/mobile-settings-image-quality.jpeg
    :alt: Mobile image quality settings
    :width: 50%

========
Language
========

Switch the application interface language. The list of languages available follows the
translations configured for your server, so a form submitted in one language is still shown
with its original labels.

.. image:: ../assets/mobile-settings-languages.jpeg
    :alt: Mobile language settings
    :width: 50%

==========
Appearance
==========

Choose how the interface looks:

* **Light**: Always use the light theme.
* **Dark**: Always use the dark theme.
* **Auto**: Follow the device's system setting, switching automatically between light and
  dark.

.. image:: ../assets/mobile-settings-apperance-dark-ligh-auto.jpeg
    :alt: Mobile appearance settings
    :width: 50%


============
Offline data
============

Controls whether the photos and files attached to downloaded datapoints are cached on this
device for offline viewing. It holds the :bolditalic:`Download media while syncing` switch
and a :bolditalic:`Download now` button to fetch pending media on demand. The full
explanation, including what happens when the switch is off, is under
:ref:`Monitoring history and offline photos<mobile_offline_data>`.


===========================
Clearing all data (log out)
===========================

Clearing all local data is done by **logging out** from the
:ref:`Profile<mobile_profile>` page (the person icon on the home screen), not from
Settings. See :ref:`Profile and logging out<mobile_profile>`.


==============
Update the App
==============

.. note::
    By regularly updating your app, you ensure optimal performance and access to the latest enhancements.

Keeping your app up-to-date ensures you have the latest features, improvements, and security updates. Follow these steps to update the app to the newest version.

#. In the Settings menu, find and select the About section. This section contains information about the app, including the current version.

.. image:: ../assets/mobile-settings-about-1.jpeg
    :alt: Mobile about screen
    :width: 50%

#. Click on the **Update application** button. The app will then check the server for the latest version available.
#. If a new version is available, you will see an option to update.
    #. Click the **Update** button to start downloading the latest version of the app.
    #. Wait patiently while the app downloads the new version. The time this takes may vary depending on your internet connection speed.
    #. Once the download is complete, follow the on-screen instructions to install the new version of the app.
#. Otherwise, click the **Cancel** button to close the dialog.

.. image:: ../assets/mobile-settings-about-update-2.jpeg
    :alt: Mobile update version
    :width: 50%

.. important::
    Sync your work **before** updating, and update on Wi-Fi where possible.


.. _mobile_troubleshooting:

Troubleshooting
---------------

.. list-table::
   :header-rows: 1
   :widths: 40 60

   * - Problem
     - What to do
   * - *"Invalid enumerator passcode"* at login
     - Check for typos (tap the eye icon). Confirm the passcode with your supervisor — it
       may have been deleted or replaced.
   * - *"No connection"* at login
     - The **first** login needs internet. Move to a place with signal or Wi-Fi.
   * - ``/app`` does not download anything
     - The installer has not been uploaded to the server. Tell your administrator.
   * - Android blocks the installation
     - Allow *install from unknown sources* for your browser, then tap the downloaded file
       again.
   * - The form I need is not in the list
     - It is not on your assignment. Ask your supervisor to add it, then press
       :bolditalic:`Sync Datapoint`.
   * - :bolditalic:`Monitoring Forms` is empty for a datapoint
     - No monitoring form is assigned to that registration form — ask your supervisor.
   * - The datapoint I want to monitor is missing
     - Press :bolditalic:`Sync Datapoint` while online. If still missing, it is outside
       your assigned area or was never registered.
   * - Submissions still show a clock icon
     - They have not synced yet. Get online and press :bolditalic:`Sync Datapoint`.
   * - Red bar: *"Unable to sync"*
     - Check you really have internet; check whether **Sync Wifi** is on; try again in a
       better signal. If it keeps failing, note the failed count and contact support.
   * - A submission shows **"File missing"**
     - The photo file was deleted from the phone, so it can never upload. Open that
       submission, **retake the photo** or **re-attach the file**, then sync again.
   * - Sync is extremely slow the first time
     - Normal — every existing datapoint in your area is being downloaded. Later syncs
       only fetch changes.
   * - The phone is full
     - Sync. Uploaded photos are removed from the phone automatically once they reach the
       server.

.. warning::
    Never use **Logout** as a fix unless support tells you to. It erases all local users,
    forms and datapoints, including anything not yet synced. See
    :ref:`Profile<mobile_profile>`.
