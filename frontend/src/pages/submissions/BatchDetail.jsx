import React, { useCallback, useMemo } from "react";
import { Button } from "antd";
import { PendingAnswers } from "../../components";
import { store, uiText } from "../../lib";

const BatchDetail = ({
  expanded,
  setReload,
  deleting,
  confirmDelete,
  setEditedRecord,
}) => {
  const activeLang = store.useState((s) => s.language.active);
  const text = useMemo(() => uiText[activeLang], [activeLang]);

  const onEditedChange = useCallback(
    (id, edited) => {
      setEditedRecord((prev) => ({ ...prev, [id]: edited }));
    },
    [setEditedRecord]
  );

  return (
    <PendingAnswers
      record={expanded}
      editable
      onEditedChange={onEditedChange}
      onSaved={() => setReload((prev) => prev + 1)}
      actions={
        <Button
          danger
          shape="round"
          disabled={deleting}
          onClick={() => confirmDelete(expanded)}
        >
          {text.deleteText}
        </Button>
      }
    />
  );
};

export default BatchDetail;
