import React, { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import { Alert, Button, Space, Spin } from "antd";
import { LoadingOutlined } from "@ant-design/icons";
import { isEqual } from "lodash";
import {
  api,
  getChangedAnswers,
  store,
  transformRawData,
  uiText,
} from "../lib";
import { useNotification } from "../util/hooks";
import RawDataTable from "./RawDataTable";

/**
 * The answers of one submission that is not published yet, with an inline
 * editor. Shared by the approval and submission screens.
 *
 * `onEditedChange(id, edited)` reports unsaved corrections, including a cell
 * that is still open, so a screen can refuse to decide on the old answers.
 */
const PendingAnswers = ({
  record,
  url = "pending-data",
  editable = false,
  onEditedChange,
  onSaved,
  actions = null,
}) => {
  const [answers, setAnswers] = useState(null);
  const [groups, setGroups] = useState([]);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [openCells, setOpenCells] = useState([]);
  const { notify } = useNotification();
  const activeLang = store.useState((s) => s.language.active);
  const allForms = store.useState((s) => s.allForms);
  const text = useMemo(() => uiText[activeLang], [activeLang]);

  const { id } = record;
  const formId = record.form?.id || record.form;
  const isEdit = Boolean(record.edit_of);
  const questionGroups = useMemo(
    () => allForms.find((f) => f.id === formId)?.content?.question_group,
    [allForms, formId]
  );

  const fetchAnswers = useCallback(
    () => api.get(`${url}/${id}`).then((res) => res.data),
    [url, id]
  );

  useEffect(() => {
    let active = true;
    fetchAnswers()
      .then((data) => {
        if (active) {
          setAnswers(data);
        }
      })
      .catch((e) => {
        console.error(e);
        if (active) {
          setFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [fetchAnswers]);

  useEffect(() => {
    if (answers && questionGroups) {
      setGroups(
        transformRawData(questionGroups, answers, { answeredOnly: isEdit })
      );
    }
  }, [answers, questionGroups, isEdit]);

  const changes = useMemo(() => getChangedAnswers(groups), [groups]);
  const edited = changes.length > 0 || openCells.length > 0;

  useEffect(() => {
    onEditedChange?.(id, edited);
  }, [onEditedChange, id, edited]);

  // Unsaved corrections are gone once the row is
  useEffect(() => () => onEditedChange?.(id, false), [onEditedChange, id]);

  const onEditingChange = useCallback((key, editing) => {
    setOpenCells((prev) => {
      const others = prev.filter((k) => k !== key);
      return editing ? [...others, key] : others;
    });
  }, []);

  const changeQuestion = (key, change) =>
    setGroups((prev) =>
      prev.map((group) => ({
        ...group,
        question: group.question.map((q) => (q.id === key ? change(q) : q)),
      }))
    );

  const resetCell = (key) =>
    changeQuestion(key, (q) => {
      const original = { ...q };
      delete original.newValue;
      return original;
    });

  const updateCell = (key, _, value) =>
    changeQuestion(key, (q) => {
      const changed = { ...q, newValue: value };
      if (isEqual(q.value, value)) {
        delete changed.newValue;
      }
      return changed;
    });

  const handleSave = () => {
    setSaving(true);
    api
      .put(`form-pending-data/${formId}?pending_data_id=${id}`, changes)
      .then(() => {
        notify({ type: "success", message: text.successDataUpdated });
        onSaved?.(id);
        return fetchAnswers()
          .then(setAnswers)
          .catch((e) => {
            console.error(e);
            setFailed(true);
          });
      })
      .catch((e) => {
        console.error(e);
        notify({
          type: "error",
          message: e?.response?.data?.message || text.errorSomething,
        });
      })
      .finally(() => {
        setSaving(false);
      });
  };

  // Every changed question can be reset
  const resetButton = useMemo(
    () =>
      groups
        .flatMap((g) => g.question)
        .reduce((all, q) => ({ ...all, [q.id]: true }), {}),
    [groups]
  );

  if (failed) {
    return <Alert type="error" showIcon message={text.answersLoadFail} />;
  }

  if (!answers || !questionGroups) {
    return (
      <Space style={{ paddingTop: 18, color: "#9e9e9e" }} size="middle">
        <Spin
          indicator={<LoadingOutlined style={{ color: "#1b91ff" }} spin />}
        />
        <span>{text.loadingText}</span>
      </Space>
    );
  }

  return (
    <div>
      {isEdit && <Alert type="info" showIcon message={text.uploadedEditHint} />}
      <div className="pending-data-outer">
        {groups.map((group) => (
          <div className="pending-data-wrapper" key={group.id}>
            <h3>{group.label}</h3>
            <RawDataTable
              updateCell={updateCell}
              resetCell={resetCell}
              onEditingChange={onEditingChange}
              dataLoading={saving}
              isEditable={editable}
              resetButton={resetButton}
              expanded={{ ...record, parent: record.parent || record.edit_of }}
              questions={group.question}
            />
          </div>
        ))}
      </div>
      {(editable || actions) && (
        <Space style={{ padding: "1rem" }}>
          {editable && (
            <Button
              type="primary"
              shape="round"
              onClick={handleSave}
              loading={saving}
              disabled={!changes.length}
            >
              {text.saveEditButton}
            </Button>
          )}
          {actions}
        </Space>
      )}
    </div>
  );
};

PendingAnswers.propTypes = {
  record: PropTypes.object.isRequired,
  url: PropTypes.string,
  editable: PropTypes.bool,
  onEditedChange: PropTypes.func,
  onSaved: PropTypes.func,
  actions: PropTypes.node,
};

export default PendingAnswers;
