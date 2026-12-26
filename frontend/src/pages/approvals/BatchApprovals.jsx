import React, { useEffect, useState, useMemo } from "react";
import { Table, Tabs } from "antd";
import { LeftCircleOutlined, DownCircleOutlined } from "@ant-design/icons";
import { api, store, uiText } from "../../lib";
import { columnsApproval } from "./";
import ApprovalDetails from "./ApprovalDetail";

const BatchApprovals = ({ onDecided }) => {
  const [batches, setBatches] = useState([]);
  const [approvalTab, setApprovalTab] = useState("my-pending");
  const [totalCount, setTotalCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [expandedKeys, setExpandedKeys] = useState([]);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const { user, levels } = store.useState((state) => state);
  const { language } = store.useState((s) => s);
  const { active: activeLang } = language;
  const text = useMemo(() => {
    return uiText[activeLang];
  }, [activeLang]);

  const columns = [...columnsApproval(levels), Table.EXPAND_COLUMN];

  const panelItems = useMemo(() => {
    const items = [
      {
        key: "my-pending",
        label: text.approvalsTab1,
      },
      {
        key: "subordinate",
        label: text.approvalsTab2,
      },
      {
        key: "approved",
        label: text.approvalsTab3,
      },
    ];

    if (user.is_superuser) {
      return items.filter((item) => item.key !== "subordinate");
    }

    return items;
  }, [text, user]);

  const finalApproval = useMemo(() => {
    if (!user.is_superuser && approvalTab === "approved") {
      return true;
    }
    return false;
  }, [user, approvalTab]);

  useEffect(() => {
    setLoading(true);
    let url = `/form-pending-batch/?page=${currentPage}`;
    if (approvalTab === "subordinate") {
      url = `${url}&subordinate=true`;
    }
    if (approvalTab === "approved") {
      url = `${url}&approved=true`;
    }
    api
      .get(url)
      .then((res) => {
        setBatches(res.data.batch);
        setTotalCount(res.data.total);
        setLoading(false);
      })
      .catch((e) => {
        console.error(e);
        setLoading(false);
      });
  }, [approvalTab, currentPage, reload]);

  const handleChange = (e) => {
    setCurrentPage(e.current);
  };

  return (
    <>
      <Tabs
        defaultActiveKey={approvalTab}
        items={panelItems}
        onChange={setApprovalTab}
      />
      <Table
        dataSource={batches}
        onChange={handleChange}
        columns={
          finalApproval ? columns.filter((c) => c.key !== "approver") : columns
        }
        loading={loading}
        pagination={{
          current: currentPage,
          total: totalCount,
          pageSize: 10,
          showSizeChanger: false,
          showTotal: (total, range) =>
            `Results: ${range[0]} - ${range[1]} of ${total} users`,
        }}
        expandedRowKeys={expandedKeys}
        onRow={(record) => ({
          onClick: () => {
            if (expandedKeys.includes(record.id)) {
              setExpandedKeys((prevExpandedKeys) =>
                prevExpandedKeys.filter((key) => key !== record.id)
              );
            } else {
              setExpandedKeys((prevExpandedKeys) => [
                ...prevExpandedKeys,
                record.id,
              ]);
            }
          },
        })}
        expandable={{
          expandedRowRender: (record) => {
            return (
              <ApprovalDetails
                record={record}
                approve={approvalTab === "my-pending"}
                setReload={(id) => {
                  setReload(id);
                  onDecided?.();
                }}
                expandedParentKeys={expandedKeys}
                setExpandedParentKeys={setExpandedKeys}
                readonly={record.approver?.status_text === "Rejected" || false}
                approvalTab={approvalTab}
              />
            );
          },
          expandIcon: ({ expanded, onExpand, record }) =>
            expanded ? (
              <DownCircleOutlined
                onClick={(e) => {
                  setExpandedKeys(expandedKeys.filter((k) => k !== record.id));
                  onExpand(record, e);
                }}
                style={{ color: "#404797", fontSize: "19px" }}
              />
            ) : (
              <LeftCircleOutlined
                onClick={(e) => {
                  setExpandedKeys([record.id]);
                  onExpand(record, e);
                }}
                style={{ color: "#404797", fontSize: "19px" }}
              />
            ),
        }}
        rowKey="id"
        rowClassName="expandable-row"
        expandRowByClick
      />
    </>
  );
};

export default React.memo(BatchApprovals);
