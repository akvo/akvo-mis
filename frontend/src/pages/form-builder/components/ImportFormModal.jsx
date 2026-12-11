import React, { useState, useEffect, useCallback } from "react";
import {
  Modal,
  Upload,
  Alert,
  Radio,
  Select,
  Button,
  Space,
  Spin,
  Result,
  Typography,
} from "antd";
import { InboxOutlined } from "@ant-design/icons";
import { useNavigate } from "react-router-dom";
import { api } from "../../../lib";
import { useNotification } from "../../../util/hooks";
import "./ImportFormModal.scss";

const { Dragger } = Upload;
const { Text } = Typography;

const MAX_FILE_SIZE_MB = 5;
const POLL_INTERVAL_MS = 2500;

const IssueList = ({ issues, type, title }) => {
  if (!issues || issues.length === 0) {
    return null;
  }
  return (
    <Alert
      type={type}
      showIcon
      style={{ marginBottom: 12 }}
      message={title}
      description={
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {issues.map((issue, idx) => (
            <li key={idx}>
              {issue.path ? <Text code>{issue.path}</Text> : null}{" "}
              {issue.message}
            </li>
          ))}
        </ul>
      }
    />
  );
};

const ImportFormModal = ({
  open,
  onClose,
  onImported,
  text,
  // FB-019: Library-template import mode (curator console).
  asTemplate = false,
  categories = [],
  onEdit,
  title,
}) => {
  const navigate = useNavigate();
  const { notify } = useNotification();

  // step: upload | review | importing | done | failed
  const [step, setStep] = useState("upload");
  const [importFormat, setImportFormat] = useState("json");
  const [file, setFile] = useState(null);
  const [preflight, setPreflight] = useState(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [errors, setErrors] = useState([]);
  const [mode, setMode] = useState("create_or_update");
  const [formType, setFormType] = useState(null);
  const [parentId, setParentId] = useState(null);
  const [parentOptions, setParentOptions] = useState([]);
  const [taskId, setTaskId] = useState(null);
  const [importedForm, setImportedForm] = useState(null);
  const [templateCats, setTemplateCats] = useState([]);

  const resetState = useCallback(() => {
    setStep("upload");
    setImportFormat("json");
    setFile(null);
    setPreflight(null);
    setPreflightLoading(false);
    setErrors([]);
    setMode("create_or_update");
    setFormType(null);
    setParentId(null);
    setTaskId(null);
    setImportedForm(null);
    setTemplateCats([]);
  }, []);

  useEffect(() => {
    if (open) {
      resetState();
    }
  }, [open, resetState]);

  const searchParentForms = useCallback(
    (search) => {
      // page_size=100 (the paginator max): the library endpoint also returns
      // the curator's drafts, so a default page of 10 could hide all the
      // published roots behind the client-side published filter below.
      const params = new URLSearchParams({ page: 1, page_size: 100 });
      if (search) {
        params.set("search", search);
      }
      // A monitoring template's parent must be a published registration
      // TEMPLATE, which the main form list excludes (FB-018) — source it from
      // the library endpoint and keep only published roots.
      const url = asTemplate
        ? `/manage/forms/library?${params.toString()}`
        : `/manage/forms?type=registration&${params.toString()}`;
      api
        .get(url)
        .then((res) => {
          const rows = (res.data.data || []).filter((f) =>
            asTemplate ? f.status === "published" : true
          );
          setParentOptions(rows.map((f) => ({ value: f.id, label: f.name })));
        })
        .catch(() => {
          setParentOptions([]);
        });
    },
    [asTemplate]
  );

  const runPreflight = (selectedFile) => {
    setPreflightLoading(true);
    setErrors([]);
    const formData = new FormData();
    formData.append("file", selectedFile);
    const url =
      importFormat === "xlsform"
        ? "/manage/forms/import/xlsform/preflight"
        : "/manage/forms/import/preflight";

    api
      .post(url, formData)
      .then((res) => {
        setPreflight(res.data);
        setFile(selectedFile);
        if (importFormat === "json") {
          if (res.data?.match?.exists) {
            setMode("create_or_update");
          }
          if (res.data?.parent?.resolved?.id) {
            setParentId(res.data.parent.resolved.id);
            setParentOptions([
              {
                value: res.data.parent.resolved.id,
                label: res.data.parent.resolved.name,
              },
            ]);
          } else if (res.data?.parent?.required) {
            searchParentForms("");
          }
        }
        setStep("review");
      })
      .catch((err) => {
        const data = err?.response?.data;
        if (data && Array.isArray(data.errors)) {
          setErrors(data.errors);
        } else {
          setErrors([
            {
              code: "preflight_failed",
              message: data?.message || text.formBuilderImportPreflightError,
            },
          ]);
        }
      })
      .finally(() => {
        setPreflightLoading(false);
      });
  };

  const beforeUpload = (selectedFile) => {
    const isXlsform = importFormat === "xlsform";
    const nameLower = selectedFile.name.toLowerCase();
    const validExt = isXlsform
      ? nameLower.endsWith(".xlsx") || nameLower.endsWith(".xls")
      : nameLower.endsWith(".json");

    if (!validExt) {
      setErrors([
        {
          code: "invalid_file",
          message: isXlsform
            ? text.formBuilderImportInvalidFileXlsform
            : text.formBuilderImportInvalidFile,
        },
      ]);
      return Upload.LIST_IGNORE;
    }
    if (selectedFile.size > MAX_FILE_SIZE_MB * 1024 * 1024) {
      setErrors([
        {
          code: "file_too_large",
          message: text.formBuilderImportFileTooLarge(MAX_FILE_SIZE_MB),
        },
      ]);
      return Upload.LIST_IGNORE;
    }
    runPreflight(selectedFile);
    return false;
  };

  const onConfirmImport = () => {
    const formData = new FormData();
    formData.append("file", file);

    let url = "/manage/forms/import";
    if (importFormat === "xlsform") {
      url = "/manage/forms/import/xlsform";
      formData.append("form_type", formType);
      if (formType === "monitoring" && parentId) {
        formData.append("parent_id", parentId);
      }
    } else {
      formData.append("mode", mode);
      if (preflight?.parent?.required && parentId) {
        formData.append("parent_id", parentId);
      }
    }
    if (asTemplate) {
      formData.append("as_template", "true");
    }

    setStep("importing");
    api
      .post(url, formData)
      .then((res) => {
        setTaskId(res.data.task_id);
      })
      .catch((err) => {
        const data = err?.response?.data;
        setErrors(
          Array.isArray(data?.errors)
            ? data.errors
            : [
                {
                  code: "import_failed",
                  message: data?.message || text.formBuilderImportFailed,
                },
              ]
        );
        setStep("failed");
      });
  };

  // Poll job status while importing
  useEffect(() => {
    if (step !== "importing" || !taskId) {
      return () => {};
    }
    const interval = setInterval(() => {
      api
        .get(`/manage/forms/import/status/${taskId}`)
        .then((res) => {
          const { status, form, errors: jobErrors } = res.data;
          if (status === "done") {
            setImportedForm(form);
            setStep("done");
            if (onImported) {
              onImported();
            }
          } else if (status === "failed") {
            setErrors(
              Array.isArray(jobErrors)
                ? jobErrors
                : [
                    {
                      code: "import_failed",
                      message: text.formBuilderImportFailed,
                    },
                  ]
            );
            setStep("failed");
          }
        })
        .catch(() => {
          // transient polling error — keep polling
        });
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [step, taskId, onImported, text]);

  const parentMissing = preflight?.parent?.required && !parentId;
  const matchExists = preflight?.match?.exists;
  // A monitoring import attaches to a parent; only a registration root carries
  // library categories, so the done-step category step is shown for those only.
  const isMonitoringImport =
    importFormat === "xlsform"
      ? formType === "monitoring"
      : Boolean(preflight?.parent?.required);

  const saveTemplateCategories = (ids) => {
    const previous = templateCats;
    setTemplateCats(ids);
    if (!importedForm?.id) {
      return;
    }
    api
      .post(`/manage/forms/library/${importedForm.id}/categories`, {
        category_ids: ids,
      })
      .catch(() => {
        // Revert the optimistic Select so the curator never sees categories
        // that were not persisted.
        setTemplateCats(previous);
        notify({ type: "error", message: text.consoleFLCategorySaveError });
      });
  };

  const renderUploadStep = () => (
    <>
      <div className="import-modal-format-section">
        <p className="import-modal-section-label">
          {text.formBuilderImportFormatLabel}
        </p>
        <Radio.Group
          value={importFormat}
          onChange={(e) => {
            setImportFormat(e.target.value);
            setErrors([]);
          }}
          optionType="button"
          buttonStyle="solid"
        >
          <Radio.Button value="json">
            {text.formBuilderImportFormatJson}
          </Radio.Button>
          <Radio.Button value="xlsform">
            {text.formBuilderImportFormatXlsform}
          </Radio.Button>
        </Radio.Group>
      </div>
      <IssueList
        issues={errors}
        type="error"
        title={text.formBuilderImportErrorsTitle}
      />
      <Spin spinning={preflightLoading}>
        <Dragger
          accept={importFormat === "xlsform" ? ".xlsx,.xls" : ".json"}
          multiple={false}
          showUploadList={false}
          beforeUpload={beforeUpload}
        >
          <p className="ant-upload-drag-icon">
            <InboxOutlined />
          </p>
          <p className="ant-upload-text">{text.formBuilderImportDraggerText}</p>
          <p className="ant-upload-hint">
            {importFormat === "xlsform"
              ? text.formBuilderImportDraggerHintXlsform(MAX_FILE_SIZE_MB)
              : text.formBuilderImportDraggerHint(MAX_FILE_SIZE_MB)}
          </p>
        </Dragger>
      </Spin>
    </>
  );

  const renderJsonReview = () => (
    <>
      <p>
        <strong>{text.formBuilderImportFormLabel}:</strong>{" "}
        {preflight?.form?.name} (ID: {preflight?.form?.id})
      </p>
      <IssueList
        issues={preflight?.warnings}
        type="warning"
        title={text.formBuilderImportWarningsTitle}
      />
      {asTemplate && matchExists && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={text.consoleFLImportUpdateExisting(
            preflight.match.form?.name
          )}
        />
      )}
      {!asTemplate && matchExists && (
        <>
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={text.formBuilderImportUpdateTitle(
              preflight.match.form?.name
            )}
            description={text.formBuilderImportUpdateDesc(
              preflight.match.form?.submission_count || 0
            )}
          />
          {preflight.match.name_mismatch && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message={text.formBuilderImportNameMismatchWarning}
            />
          )}
          <Radio.Group
            value={mode}
            onChange={(e) => setMode(e.target.value)}
            style={{ marginBottom: 12 }}
          >
            <Space direction="vertical">
              <Radio value="create_or_update">
                {text.formBuilderImportModeUpdate}
              </Radio>
              <Radio value="create_copy">
                {text.formBuilderImportModeCopy}
              </Radio>
            </Space>
          </Radio.Group>
        </>
      )}
      {preflight?.parent?.required && (
        <div style={{ marginBottom: 12 }}>
          <p style={{ marginBottom: 4 }}>
            <strong>{text.formBuilderImportParentLabel}</strong>
          </p>
          {parentMissing && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 8 }}
              message={text.formBuilderImportParentRequired}
            />
          )}
          <Select
            showSearch
            allowClear
            filterOption={false}
            style={{ width: "100%" }}
            placeholder={text.formBuilderImportParentPlaceholder}
            value={parentId}
            options={parentOptions}
            onSearch={searchParentForms}
            onChange={(val) => setParentId(val || null)}
          />
        </div>
      )}
      <Space>
        <Button
          type="primary"
          disabled={parentMissing}
          onClick={onConfirmImport}
        >
          {text.formBuilderImportConfirmButton}
        </Button>
        <Button onClick={resetState}>
          {text.formBuilderImportRetryButton}
        </Button>
      </Space>
    </>
  );

  const renderXlsformReview = () => {
    const isMonitoring = formType === "monitoring";
    const monitoringParentMissing = isMonitoring && !parentId;
    const confirmDisabled = !formType || monitoringParentMissing;

    return (
      <div className="import-modal-review-step">
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message={text.formBuilderImportXlsformNoticeTitle}
          description={text.formBuilderImportXlsformNoticeDesc}
        />

        <div className="import-modal-form-details">
          <div className="import-modal-form-name">
            <strong>{text.formBuilderImportFormLabel}:</strong>{" "}
            {preflight?.form?.name || "Untitled Form"}
          </div>
          <div className="import-modal-form-counts">
            {text.formBuilderImportQuestionsLabel}:{" "}
            {preflight?.question_count || 0} &nbsp;|&nbsp;{" "}
            {text.formBuilderImportGroupsLabel}: {preflight?.group_count || 0}
          </div>
        </div>

        {preflight?.skipped_count > 0 && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={text.formBuilderImportSkippedCount(
              preflight.skipped_count
            )}
          />
        )}

        <IssueList
          issues={preflight?.warnings}
          type="warning"
          title={text.formBuilderImportWarningsTitle}
        />

        {asTemplate && matchExists && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message={text.consoleFLImportUpdateExisting(
              preflight.match.form?.name
            )}
          />
        )}

        <div style={{ marginBottom: 16 }}>
          <p className="import-modal-section-label">
            {text.formBuilderImportFormTypeLabel} *
          </p>
          <Radio.Group
            value={formType}
            onChange={(e) => {
              const val = e.target.value;
              setFormType(val);
              if (val === "monitoring") {
                searchParentForms("");
              } else {
                setParentId(null);
              }
            }}
          >
            <Space direction="vertical">
              <Radio value="registration">
                {text.formBuilderImportFormTypeRegistration}
              </Radio>
              <Radio value="monitoring">
                {text.formBuilderImportFormTypeMonitoring}
              </Radio>
            </Space>
          </Radio.Group>
        </div>

        {isMonitoring && (
          <div style={{ marginBottom: 16 }}>
            <p className="import-modal-section-label">
              {text.formBuilderImportParentLabel} *
            </p>
            {monitoringParentMissing && (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 8 }}
                message={text.formBuilderImportParentRequired}
              />
            )}
            <Select
              showSearch
              allowClear
              filterOption={false}
              style={{ width: "100%" }}
              placeholder={text.formBuilderImportParentPlaceholder}
              value={parentId}
              options={parentOptions}
              onSearch={searchParentForms}
              onChange={(val) => setParentId(val || null)}
            />
          </div>
        )}

        <div className="import-modal-actions">
          <Space>
            <Button
              type="primary"
              disabled={confirmDisabled}
              onClick={onConfirmImport}
            >
              {text.formBuilderImportConfirmButton}
            </Button>
            <Button onClick={resetState}>
              {text.formBuilderImportRetryButton}
            </Button>
          </Space>
        </div>
      </div>
    );
  };

  const renderReviewStep = () =>
    importFormat === "xlsform" ? renderXlsformReview() : renderJsonReview();

  const renderImportingStep = () => (
    <div style={{ textAlign: "center", padding: "32px 0" }}>
      <Spin size="large" />
      <p style={{ marginTop: 16 }}>{text.formBuilderImportInProgress}</p>
    </div>
  );

  const renderDoneStep = () => (
    <>
      <Result
        status="success"
        title={text.formBuilderImportSuccess}
        subTitle={
          importedForm
            ? `${importedForm.name || ""} (${importedForm.action || ""})`
            : null
        }
        extra={[
          importedForm?.id ? (
            <Button
              key="editor"
              type="primary"
              onClick={() => {
                if (onEdit) {
                  onEdit(importedForm.id);
                } else {
                  navigate(
                    `/control-center/form-builder/${importedForm.id}/edit`
                  );
                }
              }}
            >
              {text.formBuilderImportOpenEditor}
            </Button>
          ) : null,
          <Button key="close" onClick={onClose}>
            {text.formBuilderImportCloseButton}
          </Button>,
        ].filter(Boolean)}
      />
      {asTemplate && !isMonitoringImport && importedForm?.id && (
        <div style={{ marginTop: 16 }}>
          <p style={{ marginBottom: 4 }}>
            <strong>{text.consoleFLAssignCategories}</strong>
          </p>
          <Select
            mode="multiple"
            allowClear
            style={{ width: "100%" }}
            optionFilterProp="label"
            value={templateCats}
            onChange={saveTemplateCategories}
            options={categories.map((c) => ({ value: c.id, label: c.name }))}
          />
        </div>
      )}
    </>
  );

  const renderFailedStep = () => (
    <>
      <Result status="error" title={text.formBuilderImportFailed} />
      <IssueList
        issues={errors}
        type="error"
        title={text.formBuilderImportErrorsTitle}
      />
      <Space>
        <Button type="primary" onClick={resetState}>
          {text.formBuilderImportRetryButton}
        </Button>
        <Button onClick={onClose}>{text.formBuilderImportCloseButton}</Button>
      </Space>
    </>
  );

  const stepRenderers = {
    upload: renderUploadStep,
    review: renderReviewStep,
    importing: renderImportingStep,
    done: renderDoneStep,
    failed: renderFailedStep,
  };

  return (
    <Modal
      className="import-form-modal"
      title={title || text.formBuilderImportModalTitle}
      open={open}
      onCancel={onClose}
      footer={null}
      width={560}
      maskClosable={step !== "importing"}
      closable={step !== "importing"}
      destroyOnClose
    >
      <div className="import-form-modal-body">{stepRenderers[step]()}</div>
    </Modal>
  );
};

export default ImportFormModal;
