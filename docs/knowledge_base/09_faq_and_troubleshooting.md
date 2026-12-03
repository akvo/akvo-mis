# FAQ, Common Gotchas & Unsupported Features

This document provides quick answers to common questions and explicit boundaries of what Akvo MIS and `akvo-react-form` support versus do not support (source: `akvo-react-form/README.md`, `akvo-react-form-editor/README.md`, `docs/source/formBuilder.rst`).

---

## 1. Frequently Asked Questions & Edge Cases

### Q: Can I add icons or images inside question prefix/suffix (`addonBefore` / `addonAfter`)?

- **No**. Field prefixes and suffixes accept plain text strings and standard symbols only (e.g. `+62`, `$`, `kg`, `%`). Graphic icon classes, images, and HTML tags are not supported inside `addonBefore`/`addonAfter` (source: `akvo-react-form/README.md#question`).
- *Alternative*: Use the `extra.before` HTML content block in the form schema to render rich text, badges, or images above the question.

### Q: Is there a JSON viewer tab inside the Akvo MIS Form Builder?

- **No**. While the standalone demo has a JSON tab, Akvo MIS (`/control-center/form-builder/:formId/edit`) has **3 workspace tabs: `Edit Form`, `Translations`, `Preview`**. Raw JSON schema is exported via the **`Export JSON`** toolbar button (source: `frontend/src/pages/form-builder/FormBuilderEdit.jsx`).

### Q: Does setting a color code on an option choice change how data is stored or calculated?

- **No**. Hex color codes (`#28A745`, `#DC3545`) are purely visual aids rendered as colored badges/pills in the web form. They do not alter stored submission values or export columns (source: `akvo-react-form/README.md#option`).

### Q: Can monitoring forms auto-fill past registration answers on the web?

- **No**. Automatic pre-filling from registration to monitoring forms is an exclusive capability of the **Akvo MIS mobile app**. Web forms do not automatically pull past registration values into new forms.
- *Web same-session prefill*: Web forms only support copying an answer from Question A to Question B *within the same active form session* via the `pre` schema setting (source: `akvo-react-form/README.md#pre-filled-question`).

### Q: Why didn't skip logic copy over when I duplicated a question?

- Skip logic rules are intentionally **not copied** when clicking **"COPY QUESTION HERE"** to prevent circular or conflicting dependencies. Configure skip logic explicitly on the new question (source: `akvo-react-form-editor/README.md`).

### Q: How do I download the Akvo MIS mobile app?

- **Platform**: Android only (there is no iOS version). It is **NOT** available on Google Play Store or Apple App Store.
- **Method 1 (From Web App)**: In the web platform, click **Download App** (Android icon) at the bottom of the left navigation sidebar. A modal opens with a **QR code** to scan with your phone camera, plus a direct download link.
- **Method 2 (Directly on Phone)**: On your Android device, open a mobile web browser and go to `https://<your-server-url>/app`. This directly downloads the installer APK file (`.apk`).
- **Installation**: Tap the downloaded `.apk` file (allow "install from unknown sources" if prompted), and log in with your 8-character **mobile assignment passcode** provided by your supervisor (source: `docs/source/mobileApp.rst`).

### Q: What question types are supported in Akvo MIS?

- Exactly **13 question types** are supported in Akvo MIS (`frontend/src/lib/constants.js`): `input` (Text), `text` (TextArea/Memo), `number` (Number), `date` (Date), `image` (Photo/Image), `geo` (Geopoint), `option` (Single Choice), `multiple_option` (Multiple Choice), `cascade` (Cascade Select), `entity` (Entity Cascade), `autofield` (Calculated Autofield), `attachment` (File Attachment), and `signature` (Digital Signature).
- Types like `tree`, `table`, `geotrace`, and `geoshape` are restricted/unsupported in the standard Akvo MIS Form Builder.

### Q: How do I make a section repeatable in Form Builder?

- Click the Question Group header/settings icon, and toggle **`Repeatable`** to `true`. This allows respondents/enumerators to dynamically click `+ Add Row/Member` to enter multiple rows during data collection (source: `docs/knowledge_base/01_form_builder_editor_guide.md`).

### Q: How do I view previous versions or rollback a form?

- Click the **Version History** button (clock icon `HistoryOutlined`) in the top action toolbar above the Form Builder canvas. This opens the Version History Drawer on the right, listing all published version snapshots with dates, preview, and restore options (source: `frontend/src/pages/form-builder/FormBuilderEdit.jsx`).

### Q: How do I export or share my form definition?

- In the top action toolbar of the Form Builder Edit page, click **`Export JSON`** to download the raw JSON schema, **`Export XLSForm`** to download the Excel survey sheet, or **`Export Administration CSV`** for the cascade structure.

### Q: How do I mask sensitive PIN codes or passwords on screen?

- In the question settings modal for an `input` (text) question, enable the **Mask / Password (`hiddenString`)** toggle. This displays dots instead of text as the user types, with an eye toggle to show/hide (source: `docs/knowledge_base/06_advanced_properties_and_modifiers.md`). It is a setting modifier on `input`, not a separate question type.

### Q: How do I enable double entry verification to prevent typos?

- In the question settings modal for an `input` or `number` question, enable the **Double Entry (`requiredDoubleEntry`)** toggle. This requires the user to enter the same value twice and blocks form submission until both entries match (source: `docs/knowledge_base/06_advanced_properties_and_modifiers.md`).

### Q: Can I create Matrix / Table questions in the visual Form Builder drag-and-drop UI?

- Table / Matrix questions are defined in the **raw form JSON schema** and cannot be constructed via drag-and-drop in the visual UI (source: `akvo-react-form/README.md#columns`).

### Q: What operator is used to combine multiple skip logic rules?

- The `dependency_rule` property controls multiple rules: `"AND"` (default: all must be true) or `"OR"` (at least one must be true) (source: `akvo-react-form/README.md#dependency-rule-logic`).

### Q: Can the form builder on Kobo (or forms created in KoboToolbox / ODK) be used in Akvo MIS?

- **Direct Web Builder Embed**: **No**. You cannot directly embed or run Kobo's web form builder inside Akvo MIS.
- **Importing Kobo Forms**: **Yes, fully supported**. You can transition forms created in KoboToolbox or ODK into Akvo MIS by exporting them as standard **XLSForm (`.xlsx`)** files from Kobo, and then using the **"Import Form"** feature in Akvo MIS.
- **How to Import**:
  1. In KoboToolbox or ODK, export your questionnaire as an **XLSForm (.xlsx)**.
  2. In Akvo MIS, go to **Control Centre > Form Builder** (`/control-center/form-builder`).
  3. Click the **Import Form** button in the top action toolbar.
  4. Select **XLSForm (.xlsx)** and specify whether the form is a **Registration** or **Monitoring** form.
  5. Upload your `.xlsx` file. Akvo MIS parses standard questions, choices, multi-language translations (`label::*`), and skip logic, creating a new native draft form in the Form Builder (source: `frontend/src/pages/form-builder/components/ImportFormModal.jsx`, `docs/source/formBuilder.rst`).

### Q: How do I import an existing form (JSON or XLSForm) into Akvo MIS?

- On the Form Builder List page (**Control Centre > Form Builder**), click the **`Import Form`** button.
- Choose your import format:
  - **JSON (`.json`)**: For form schemas exported from another Akvo MIS instance.
  - **XLSForm (`.xlsx` / `.xls`)**: For spreadsheets authored in KoboToolbox, ODK Build, or Excel.
- Select the form type (Registration or Monitoring), upload your file, review preflight compatibility notes, and open the generated draft in the Form Builder.


### Q: How do I onboard an existing spreadsheet (forms and data) with "Onboard spreadsheet"?

- On the Form Builder List page (**Control Centre > Form Builder**), click **`Onboard spreadsheet`** and upload one CSV or `.xlsx` file (up to 10 MB and 50,000 rows; an `.xlsx` may hold several sheets).
- MIS drafts a **Proposal**: administration units to add, the forms and their questions, the column-to-question mapping and the columns it will not load. Review it, keep or drop columns, or type a change and click **Revise**. **Blocked** forms must be resolved or they are left out. Click **Apply** to create the forms and load the records; the **Onboarding Report** lists records loaded and every skipped row or dropped answer (source: `frontend/src/pages/data-onboarding/`, `docs/source/inputChannel.rst`).
- Past onboardings are listed under **Data Onboardings** (`/control-center/data-onboarding`).

### Q: How do I link monitoring data to a registration form with Spreadsheet Onboarding?

- Put both in **the same file**. One onboarding always creates new forms; it cannot attach monitoring data to a form already in MIS or created by an earlier onboarding.
- Use a registration sheet (one row per record) and a monitoring sheet (one row per visit) with a column holding the registration record's ID. A single sheet where the ID repeats on several rows also works: constant values become the registration form, changing values a monitoring form.
- Uploaded alone, monitoring data is read as a registration form. Registration forms need location (administration level) columns, so the form is **Blocked** with "The sheet has no location column". Fix: merge the monitoring sheet into the registration file and upload again. Monitoring sheets need no location columns: visits take the location of their registration record (source: `backend/api/v1/v1_data_onboarding/ambiguity.py`, `backend/api/v1/v1_data_onboarding/tasks.py`).
- To add more records to a form that already exists, use **Data > Data Upload** (bulk upload) instead.
