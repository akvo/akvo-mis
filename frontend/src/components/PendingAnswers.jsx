import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import PropTypes from "prop-types";
import { Alert, Button, Space, Spin } from "antd";
import { LoadingOutlined } from "@ant-design/icons";
import { omit } from "lodash";
import {
  api,
  countHiddenAnswers,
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
 *
 * `onLoadedChange(id, loaded)` says whether the current answers are on the
 * screen. A screen can hold back a decision until they are.
 *
 * `drafts` is a ref of the screen that keeps the corrections by submission,
 * so they survive paging. The answers are loaded again when `record.version`
 * changes, which means somebody edited the submission.
 */
const PendingAnswers = ({
  record,
  url = "pending-data",
  editable = false,
  drafts,
  onEditedChange,
  onLoadedChange,
  onSaved,
  actions = null,
}) => {
  const { id, version } = record;
  const [answers, setAnswers] = useState(null);
  const [loaded, setLoaded] = useState(null);
  // New values by question, see the ids of transformRawData
  const [draft, setDraft] = useState(() => drafts?.current[id] || {});
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [openCells, setOpenCells] = useState([]);
  const { notify } = useNotification();
  const activeLang = store.useState((s) => s.language.active);
  const allForms = store.useState((s) => s.allForms);
  const text = useMemo(() => uiText[activeLang], [activeLang]);

  const formId = record.form?.id || record.form;
  const isEdit = Boolean(record.edit_of);
  const questionGroups = useMemo(
    () => allForms.find((f) => f.id === formId)?.content?.question_group,
    [allForms, formId]
  );

  useEffect(() => {
    let active = true;
    setFailed(false);
    api
      .get(`${url}/${id}`)
      .then((res) => {
        if (active) {
          setAnswers(res.data);
          setLoaded({ version, reload });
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
  }, [url, id, version, reload]);

  const groups = useMemo(() => {
    if (!answers || !questionGroups) {
      return [];
    }
    return transformRawData(questionGroups, answers, {
      answeredOnly: isEdit,
    }).map((group) => ({
      ...group,
      question: group.question.map((q) =>
        q.id in draft ? { ...q, newValue: draft[q.id] } : q
      ),
    }));
  }, [answers, questionGroups, isEdit, draft]);

  const hiddenAnswers = useMemo(
    () => countHiddenAnswers(questionGroups, answers || []),
    [questionGroups, answers]
  );

  const changes = useMemo(() => getChangedAnswers(groups), [groups]);
  const hasOpenCell = openCells.length > 0;
  // Until the answers are there, a kept correction cannot be compared
  const isReady = Boolean(answers && questionGroups);
  const hasChanges =
    changes.length > 0 || (!isReady && Object.keys(draft).length > 0);
  const edited = hasChanges || hasOpenCell;
  const isLoaded = loaded?.version === version && loaded?.reload === reload;

  const kept = useRef(false);
  useEffect(() => {
    kept.current = Boolean(drafts) && hasChanges;
    if (drafts) {
      drafts.current[id] = draft;
    }
  }, [drafts, id, draft, hasChanges]);

  useEffect(() => {
    onEditedChange?.(id, edited);
  }, [onEditedChange, id, edited]);

  // What the screen does not keep is gone once the row is
  useEffect(
    () => () => onEditedChange?.(id, kept.current),
    [onEditedChange, id]
  );

  useEffect(() => {
    onLoadedChange?.(id, isLoaded);
  }, [onLoadedChange, id, isLoaded]);

  // A closed row holds nothing back
  useEffect(() => () => onLoadedChange?.(id, true), [onLoadedChange, id]);

  const onEditingChange = useCallback((key, editing) => {
    setOpenCells((prev) => {
      const others = prev.filter((k) => k !== key);
      return editing ? [...others, key] : others;
    });
  }, []);

  const resetCell = (key) => {
    setDraft((prev) => omit(prev, [key]));
  };

  const updateCell = (key, _, value) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const handleSave = () => {
    setSaving(true);
    api
      .put(`form-pending-data/${formId}?pending_data_id=${id}`, changes)
      .then(() => {
        notify({ type: "success", message: text.successDataUpdated });
        setDraft({});
        setReload((prev) => prev + 1);
        onSaved?.(id);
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
    return (
      <Alert
        type="error"
        showIcon
        message={text.answersLoadFail}
        action={
          <Button size="small" onClick={() => setReload((prev) => prev + 1)}>
            {text.tryAgain}
          </Button>
        }
      />
    );
  }

  if (allForms.length && !questionGroups) {
    return <Alert type="error" showIcon message={text.reviewFormMissing} />;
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
      {hiddenAnswers > 0 && (
        <Alert
          type="warning"
          showIcon
          message={text.hiddenAnswersHint.replace("{count}", hiddenAnswers)}
        />
      )}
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
              disabled={!changes.length || hasOpenCell}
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
  drafts: PropTypes.shape({ current: PropTypes.object }),
  onEditedChange: PropTypes.func,
  onLoadedChange: PropTypes.func,
  onSaved: PropTypes.func,
  actions: PropTypes.node,
};

export default PendingAnswers;
