import React, { useCallback, useMemo } from "react";
import { Button, Modal } from "antd";
import { ExclamationCircleOutlined } from "@ant-design/icons";
import { PendingAnswers } from "../../components";
import { store, uiText } from "../../lib";

const BatchDetail = ({
  expanded,
  setReload,
  deleting,
  handleDelete,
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

  const confirmDelete = () => {
    Modal.confirm({
      title: "Are you sure to delete this batch?",
      icon: <ExclamationCircleOutlined />,
      content: "Once you have deleted you can't get it back",
      okText: "Yes",
      okType: "danger",
      cancelText: "No",
      onOk: () => {
        handleDelete(expanded);
      },
    });
  };

  return (
    <PendingAnswers
      record={expanded}
      editable
      onEditedChange={onEditedChange}
      onSaved={setReload}
      actions={
        <Button
          danger
          shape="round"
          disabled={deleting}
          onClick={confirmDelete}
        >
          {text.deleteText}
        </Button>
      }
    />
  );
};

export default BatchDetail;
