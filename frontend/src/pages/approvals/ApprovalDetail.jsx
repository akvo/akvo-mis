import React, {
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
} from "react";
import {
  Row,
  Col,
  Table,
  Tabs,
  Input,
  Checkbox,
  Button,
  Space,
  List,
} from "antd";
import {
  LeftCircleOutlined,
  DownCircleOutlined,
  PaperClipOutlined,
} from "@ant-design/icons";
import {
  api,
  store,
  config,
  uiText,
  APPROVAL_STATUS_APPROVED,
  APPROVAL_STATUS_REJECTED,
  columnsRawData,
} from "../../lib";
import { PendingAnswers } from "../../components";
import { useNotification } from "../../util/hooks";
import { getTimeDifferenceText } from "../../util/date";
const { TextArea } = Input;
const { TabPane } = Tabs;

const summaryColumns = [
  {
    title: "Question",
    dataIndex: "question",
    key: "question",
  },
  {
    title: "Value",
    dataIndex: "value",
    key: "value",
    render: (value, row) => {
      if (row.type === "Option" || row.type === "Multiple_Option") {
        const data = value
          .filter((x) => x.total)
          .map((val) => `${val.type} - (${val.total})`);
        return (
          <ul className="option-list blue">
            {data.map((d, di) => (
              <li key={di}>{d}</li>
            ))}
          </ul>
        );
      }
      return <span className="blue">value</span>;
    },
  },
];

const ApprovalDetail = ({
  record: batch,
  approve,
  setReload,
  expandedParentKeys,
  setExpandedParentKeys,
  approvalTab,
}) => {
  const [values, setValues] = useState([]);
  const [rawValues, setRawValues] = useState([]);
  const [columns, setColumns] = useState(summaryColumns);
  const [loading, setLoading] = useState(true);
  const [approving, setApproving] = useState(null);
  const [selectedTab, setSelectedTab] = useState("data-summary");
  const [expandedRowKeys, setExpandedRowKeys] = useState([]);
  const [editedRows, setEditedRows] = useState({});
  const drafts = useRef({});
  const [comments, setComments] = useState([]);
  const [comment, setComment] = useState("");
  const { notify } = useNotification();
  const [checkedState, setCheckedState] = useState(
    new Array(batch.form?.approval_instructions?.action.length).fill(false)
  );
  const [attachments, setAttachments] = useState([]);
  const { language } = store.useState((s) => s);
  const { approvalsLiteral } = config;
  const { active: activeLang } = language;
  const text = useMemo(() => {
    return uiText[activeLang];
  }, [activeLang]);

  const allowApprove = useMemo(() => {
    return batch?.approver?.some((a) => a?.allow_approve);
  }, [batch?.approver]);

  //for checking the null value
  const approveButtonEnable = useMemo(() => {
    if (batch.form?.approval_instructions === null) {
      return false;
    }
    return !checkedState.every(Boolean);
  }, [batch, checkedState]);

  const handleApprove = (batch, status) => {
    setApproving(status);
    const approval = batch?.approver?.find((a) => a?.allow_approve);
    let payload = {
      approval: approval?.id,
      status: status,
    };
    if (!comment.length) {
      setApproving(null);
      notify({
        type: "warning",
        message: text.approveNoteRequired,
      });
      return;
    }
    payload = { ...payload, comment: comment };
    api
      .post("pending-data/approve", payload)
      .then(() => {
        setExpandedParentKeys(expandedParentKeys.filter((e) => e !== batch.id));
        setReload(batch?.id);
        setApproving(null);
      })
      .catch((e) => {
        console.error(e);
        notify({
          type: "error",
          message: e?.response?.data?.message || text.errorSomething,
        });
        setApproving(null);
      });
  };

  useEffect(() => {
    setSelectedTab("data-summary");
    api.get(`/batch/comment/${batch.id}`).then((res) => {
      setComments(res.data);
    });
  }, [batch]);

  const onEditedChange = useCallback((id, edited) => {
    setEditedRows((prev) => ({ ...prev, [id]: edited }));
  }, []);

  const handleTabSelect = (e) => {
    if (loading) {
      return;
    }
    if (e === "data-summary") {
      setColumns(summaryColumns);
    } else {
      setExpandedRowKeys([]);
      setColumns([...columnsRawData, Table.EXPAND_COLUMN]);
    }
    setSelectedTab(e);
  };

  useEffect(() => {
    setLoading(true);
    if (selectedTab === "data-summary") {
      api
        .get(`/batch/summary/${batch.id}`)
        .then((res) => {
          const data = res.data.map((r, i) => {
            return { key: `Q-${i}`, ...r };
          });
          setColumns(summaryColumns);
          setValues(data);
          setLoading(false);
        })
        .catch((err) => {
          console.error(err);
          setLoading(false);
        });
    }
    if (selectedTab === "raw-data") {
      api
        .get(`/form-pending-data-batch/${batch.id}`)
        .then((res) => {
          setColumns([...columnsRawData, Table.EXPAND_COLUMN]);
          setRawValues(
            res.data.map((x) => ({
              key: x.id,
              ...x,
            }))
          );
          setLoading(false);
        })
        .catch((e) => {
          console.error(e);
          setLoading(false);
        });
    }
  }, [selectedTab, batch]);

  const handleCheckboxChange = (position) => {
    const updatedCheckedState = checkedState.map((item, index) =>
      index === position ? !item : item
    );

    setCheckedState(updatedCheckedState);
  };

  const fetchAttachments = useCallback(async () => {
    try {
      const response = await api.get(`/batch/attachments/${batch.id}`);
      setAttachments(response.data);
    } catch (error) {
      console.error("Error fetching attachments:", error);
    }
  }, [batch.id]);

  useEffect(() => {
    fetchAttachments();
  }, [fetchAttachments]);

  return (
    <div>
      <Tabs centered activeKey={selectedTab} onTabClick={handleTabSelect}>
        <TabPane tab="Data Summary" key="data-summary" />
        <TabPane tab="Raw Data" key="raw-data" />
      </Tabs>
      <Table
        loading={loading}
        dataSource={selectedTab === "raw-data" ? rawValues : values}
        pagination={selectedTab === "raw-data" ? { pageSize: 10 } : false}
        columns={columns}
        style={{ borderBottom: "solid 1px #ddd" }}
        rowKey="id"
        expandable={
          selectedTab === "raw-data"
            ? {
                expandedRowKeys,
                expandedRowRender: (record) => (
                  <PendingAnswers
                    record={record}
                    url="data"
                    drafts={drafts}
                    editable={approve}
                    onEditedChange={onEditedChange}
                  />
                ),
                expandIcon: ({ expanded, onExpand, record }) =>
                  expanded ? (
                    <DownCircleOutlined
                      onClick={(e) => {
                        setExpandedRowKeys([]);
                        onExpand(record, e);
                      }}
                      style={{ color: "#404797", fontSize: "19px" }}
                    />
                  ) : (
                    <LeftCircleOutlined
                      onClick={(e) => {
                        setExpandedRowKeys([record.id]);
                        onExpand(record, e);
                      }}
                      style={{ color: "#404797", fontSize: "19px" }}
                    />
                  ),
              }
            : false
        }
        onRow={(record) => ({
          onClick: () => {
            if (expandedRowKeys.includes(record.id)) {
              setExpandedRowKeys((prevExpandedKeys) =>
                prevExpandedKeys.filter((key) => key !== record.id)
              );
            } else {
              setExpandedRowKeys((prevExpandedKeys) => [
                ...prevExpandedKeys,
                record.id,
              ]);
            }
          },
        })}
        rowClassName={(record) =>
          `expandable-row ${
            editedRows[record.id] ? "row-edited" : "row-normal sticky"
          }`
        }
        expandRowByClick
      />
      {attachments.length > 0 && (
        <div className="attachments">
          <div className="pending-data-list-header">
            <h3>{text.batchAttachments}</h3>
          </div>
          <div className="pending-data-list">
            <List
              itemLayout="horizontal"
              dataSource={attachments}
              renderItem={(item) => (
                <List.Item
                  actions={[
                    <a
                      href={item.file_path}
                      target="_blank"
                      rel="noopener noreferrer"
                      download={item.file_path}
                      key={`${item.id}-view`}
                    >
                      {text.viewText}
                    </a>,
                  ]}
                >
                  <List.Item.Meta
                    title={
                      <div style={{ fontSize: "12px" }}>
                        <span style={{ color: "#ACAAAA", marginLeft: "6px" }}>
                          {getTimeDifferenceText(
                            item.created,
                            "YYYY-MM-DD hh:mm a"
                          )}
                        </span>
                      </div>
                    }
                    description={item.name}
                  />
                </List.Item>
              )}
            />
          </div>
        </div>
      )}
      <div className="pending-data-list-header">
        <h3>{text.notesFeedback}</h3>
      </div>
      {!!comments.length && (
        <div className="pending-data-list">
          <List
            itemLayout="horizontal"
            dataSource={comments}
            renderItem={(item) => (
              <List.Item
                actions={
                  item.file_path
                    ? [
                        <a
                          href={item.file_path}
                          target="_blank"
                          rel="noopener noreferrer"
                          download={item.file_path}
                          key={`${item.id}-view`}
                        >
                          <Button
                            type="link"
                            icon={<PaperClipOutlined />}
                            style={{ padding: 0 }}
                          >
                            {text.viewAttachment}
                          </Button>
                        </a>,
                      ]
                    : []
                }
              >
                <List.Item.Meta
                  title={
                    <div style={{ fontSize: "12px" }}>
                      {item.user.name}
                      <span style={{ color: "#ACAAAA", marginLeft: "6px" }}>
                        {getTimeDifferenceText(
                          item.created,
                          "YYYY-MM-DD hh:mm a"
                        )}
                      </span>
                    </div>
                  }
                  description={item.comment}
                />
              </List.Item>
            )}
          />
        </div>
      )}

      <TextArea
        rows={4}
        onChange={(e) => setComment(e.target.value)}
        disabled={!allowApprove}
      />
      <Row justify="space-between">
        {approvalTab !== "approved" && (
          <Col style={{ marginTop: "20px" }} span={24}>
            <p>{batch.form?.approval_instructions?.text}</p>
            <Space direction="vertical">
              {batch.form?.approval_instructions?.action?.map((item, index) => (
                <div key={index}>
                  <Checkbox
                    checked={checkedState[index]}
                    onChange={() => handleCheckboxChange(index)}
                  >
                    {item}
                  </Checkbox>
                </div>
              ))}
            </Space>
          </Col>
        )}
        <Col span={24}>
          <Space style={{ marginTop: "20px", float: "right" }}>
            <Button
              type="danger"
              onClick={() => handleApprove(batch, APPROVAL_STATUS_REJECTED)}
              disabled={!allowApprove || approveButtonEnable}
              shape="round"
              loading={approving === APPROVAL_STATUS_REJECTED}
            >
              {text.rejectText}
            </Button>
            <Button
              type="primary"
              onClick={() => handleApprove(batch, APPROVAL_STATUS_APPROVED)}
              disabled={!allowApprove || approveButtonEnable}
              shape="round"
              loading={approving === APPROVAL_STATUS_APPROVED}
            >
              {approvalsLiteral({ isButton: true })}
            </Button>
          </Space>
        </Col>
      </Row>
    </div>
  );
};

export default React.memo(ApprovalDetail);
