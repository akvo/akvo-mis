import React from "react";
import { Space, Tag } from "antd";

/** Columns of the simple approval queue, for the page and the panel. */
export const reviewColumns = (text) => [
  {
    title: text.reviewDatapointCol,
    dataIndex: "name",
    key: "name",
    render: (name, row) => (
      <Space direction="vertical" size={2}>
        <span>{name}</span>
        {row.parent && (
          <span style={{ color: "#8c8c8c" }}>{row.parent.name}</span>
        )}
        {row.parent?.is_pending && (
          <Tag color="orange">{text.reviewParentPending}</Tag>
        )}
        {row.edit_of && <Tag color="blue">{text.reviewUploadedEdit}</Tag>}
      </Space>
    ),
  },
  {
    title: text.reviewFormCol,
    dataIndex: "form",
    key: "form",
    render: (form) => form.name,
  },
  {
    title: text.reviewAreaCol,
    dataIndex: "administration",
    key: "administration",
  },
  {
    title: text.reviewSubmittedCol,
    dataIndex: "created",
    key: "created",
    render: (created, row) => (
      <Space direction="vertical" size={2}>
        <span>{row.created_by}</span>
        <span style={{ color: "#8c8c8c" }}>{created}</span>
      </Space>
    ),
  },
];
