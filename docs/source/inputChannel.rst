.. raw:: html

    <style>
      .bolditalic {font-style: italic; font-weight: 700;}
      .heading {font-size: 34px; font-weight: 700;}
    </style>

.. role:: heading

:heading:`Input Channels`

.. role:: bolditalic
  :class: bolditalic


.. _webforms:

Webforms
---------

1. From the submissions section of the control centre, select the questionnaire you would like to enter data against and click the :bolditalic:`ADD NEW` button to open the webform.

.. image:: ../assets/manage-data-add.png
    :alt: Add new
    :width: 100%

2. Fill all the mandatory fields (check the left pane of the webform to ensure all the sections are checked and keep an eye on the progress bar at the bottom) and then click the :bolditalic:`SUBMIT` button to upload your data.

.. image:: ../assets/manage-data-webforms.png
    :alt: Submit
    :width: 100%

3. Once you submit your form, you will be redirected to a page with the option to either add a new submission or to proceed to batch your data to send it for approval.

.. image:: ../assets/manage-data-thanking-1.png
    :alt: New Submission
    :width: 100%

.. _bulk-upload:

Bulk Upload
------------

Instead of entering submissions one at a time, you can upload many at once from
a spreadsheet. Open :bolditalic:`Data` → :bolditalic:`Data Upload` from the
control-center sidebar.

.. image:: ../assets/data-upload.png
    :alt: Bulk data upload page
    :width: 100%

1. :bolditalic:`Download the template.` Under *"If you do not already have a
   template"*, select the questionnaire and click :bolditalic:`Download` to get
   a spreadsheet with the correct columns for that form.
2. :bolditalic:`Fill in the template` on your computer, one submission per row.
3. :bolditalic:`Upload your data.` Select the questionnaire and administrative
   area, then choose your file. To update existing submissions rather than add
   new ones, tick :bolditalic:`Update Existing Data` first.

Spreadsheet Onboarding
-----------------------

Spreadsheet Onboarding turns an existing spreadsheet into new forms, new
administration units and loaded records in one go. Unlike Bulk Upload, you do
not need a form or a template first. Open :bolditalic:`Form Builder` from the
control-center sidebar and click :bolditalic:`Onboard spreadsheet`.

1. :bolditalic:`Upload one file.` A CSV, or an xlsx with one or more sheets,
   up to 10 MB and 50,000 rows. The file can also be a form definition (an
   XLSForm, an Akvo Flow export, a question list), which gives forms only.
2. :bolditalic:`Review the Proposal.` MIS drafts the units to add, the forms
   and their questions, which column feeds which question, and the columns it
   will not load, with reasons. Keep or drop columns, or describe any other
   change and click :bolditalic:`Revise`. A form shown as
   :bolditalic:`Blocked` must be resolved first, or it is left out.
3. :bolditalic:`Apply.` MIS adds the units, creates the forms and loads the
   records. The :bolditalic:`Onboarding Report` lists the records loaded and
   every skipped row or dropped answer with its reason.

Past onboardings are listed under :bolditalic:`Data Onboardings`.

How to prepare the file
~~~~~~~~~~~~~~~~~~~~~~~~

* :bolditalic:`One file is one onboarding.` Every onboarding creates new forms.
  It cannot add records to a form already in MIS, nor link to forms from an
  earlier onboarding. To load more records into an existing form, use
  :ref:`Bulk Upload <bulk-upload>`.
* :bolditalic:`Registration and monitoring go in the same file.` A
  registration sheet holds one row per record (a site, a household). A
  monitoring sheet holds one row per visit and needs a column with the ID of
  the registration record it belongs to. A single sheet where the same ID
  repeats on several rows also works: values that never change per ID go to
  the registration form, values that change go to a monitoring form.
* :bolditalic:`Monitoring data alone cannot be onboarded.` Uploaded on its own,
  a monitoring sheet is read as a registration form, which then needs location
  columns. Merge it into the file that holds its registration data instead.
* :bolditalic:`Registration sheets need location columns`, one per
  administration level, top level first (for example Province, District,
  Village). A registration sheet without them is blocked. Monitoring sheets
  need none: visits take the location of their registration record.
* :bolditalic:`Photos and files` cannot be loaded from a spreadsheet. Columns
  of personal data are left out unless they name the record.
