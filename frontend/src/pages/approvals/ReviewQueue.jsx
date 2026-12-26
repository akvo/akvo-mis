import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Alert, Button, Input, Modal, Select, Space, Table, Tabs } from "antd";
import { DownCircleOutlined, LeftCircleOutlined } from "@ant-design/icons";
import { useSearchParams } from "react-router-dom";
import { PendingAnswers } from "../../components";
import AdministrationDropdownLocal from "../../components/filters/AdministrationDropdownLocal";
import { api, store, uiText } from "../../lib";
import { useNotification } from "../../util/hooks";
import { reviewColumns } from "./reviewColumns";

const PENDING = "pending";
const REJECTED = "rejected";
const PAGE_SIZE = 10;

const withCount = (message, count) => message.replace("{count}", count);

/** Submissions waiting for the user's review, in simple approval mode. */
const ReviewQueue = () => {
  // Settings links straight to the rejected submissions
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState(
    searchParams.get("status") === REJECTED ? REJECTED : PENDING
  );
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({});
  const [reload, setReload] = useState(0);
  const [rows, setRows] = useState([]);
  const [totals, setTotals] = useState({ [PENDING]: 0, [REJECTED]: 0 });
  const [loading, setLoading] = useState(true);
  const [deciding, setDeciding] = useState(false);
  const [selected, setSelected] = useState([]);
  const [expandedKeys, setExpandedKeys] = useState([]);
  const [edited, setEdited] = useState({});
  // Open rows whose answers are not on the screen (yet)
  const [unseen, setUnseen] = useState({});
  const drafts = useRef({});
  const [skipped, setSkipped] = useState([]);
  const { notify } = useNotification();
  const { user, forms, allForms } = store.useState((s) => s);
  const activeLang = store.useState((s) => s.language.active);
  const text = useMemo(() => uiText[activeLang], [activeLang]);

  const showError = useCallback(
    (e) => {
      console.error(e);
      notify({
        type: "error",
        message: e?.response?.data?.message || text.errorSomething,
      });
    },
    [notify, text]
  );

  useEffect(() => {
    // A slow answer for a previous tab or page must not replace this one
    let active = true;
    const fetchQueue = (status, pageNumber) => {
      const params = new URLSearchParams({ status, page: pageNumber });
      Object.entries(filters).forEach(([key, value]) => {
        if (value) {
          params.append(key, value);
        }
      });
      return api.get(`pending-review?${params}`).then((res) => res.data);
    };
    const otherTab = tab === PENDING ? REJECTED : PENDING;
    setLoading(true);
    fetchQueue(tab, page)
      .then(({ data, total }) => {
        if (active) {
          setRows(data);
          setTotals((prev) => ({ ...prev, [tab]: total }));
          setSelected((prev) =>
            prev.filter((id) => data.some((d) => d.id === id))
          );
        }
      })
      .catch((e) => {
        if (!active) {
          return;
        }
        if (e?.response?.status === 404 && page > 1) {
          // Everything on the last page has been decided
          setPage(1);
          return;
        }
        setRows([]);
        setSelected([]);
        showError(e);
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });
    fetchQueue(otherTab, 1)
      .then(({ total }) => {
        if (active) {
          setTotals((prev) => ({ ...prev, [otherTab]: total }));
        }
      })
      .catch((e) => {
        console.error(e);
      });
    return () => {
      active = false;
    };
  }, [tab, page, filters, reload, showError]);

  const resetView = () => {
    setPage(1);
    setRows([]);
    setSelected([]);
    setExpandedKeys([]);
    setSkipped([]);
  };

  const changeTab = (key) => {
    resetView();
    setTab(key);
  };

  const changeFilter = (change) => {
    resetView();
    setFilters((prev) => ({ ...prev, ...change }));
  };

  const onEditedChange = useCallback((id, isEdited) => {
    setEdited((prev) => ({ ...prev, [id]: isEdited }));
  }, []);

  const onLoadedChange = useCallback((id, isLoaded) => {
    setUnseen((prev) => ({ ...prev, [id]: !isLoaded }));
  }, []);

  const refresh = () => {
    setReload((prev) => prev + 1);
  };

  const run = (request) => {
    setDeciding(true);
    setSkipped([]);
    return request()
      .catch(showError)
      .finally(() => {
        setDeciding(false);
        // Also after a failure: the list may be out of date
        refresh();
      });
  };

  // Tells the server what we saw, so it can refuse what was edited since
  const versionsOf = (ids) =>
    rows
      .filter((r) => ids.includes(r.id))
      .reduce((all, r) => ({ ...all, [r.id]: r.version }), {});

  const decide = (decision, ids) =>
    run(() =>
      api
        .post(`pending-review/${decision}`, { ids, versions: versionsOf(ids) })
        .then(({ data }) => {
          if (data.updated.length) {
            notify({
              type: "success",
              message: withCount(
                decision === "approve"
                  ? text.reviewApproved
                  : text.reviewRejected,
                data.updated.length
              ),
            });
          }
          setSelected((prev) =>
            prev.filter((id) => !data.updated.includes(id))
          );
          setSkipped(
            data.skipped.map(({ id, reason }) => ({
              id,
              name: rows.find((r) => r.id === id)?.name || id,
              reason: text.reviewSkipReasons[reason] || reason,
            }))
          );
        })
    );

  const confirmDecision = (decision, ids) => {
    const approving = decision === "approve";
    Modal.confirm({
      title: withCount(
        approving ? text.reviewApproveTitle : text.reviewRejectTitle,
        ids.length
      ),
      content: approving ? text.reviewApproveDesc : text.reviewRejectDesc,
      okText: approving ? text.approveText : text.rejectText,
      okType: approving ? "primary" : "danger",
      cancelText: text.cancelButton,
      onOk: () => {
        decide(decision, ids);
      },
    });
  };

  const confirmDelete = (row) => {
    Modal.confirm({
      title: text.reviewDeleteTitle.replace("{name}", row.name),
      content: text.reviewDeleteDesc,
      okText: text.deleteText,
      okType: "danger",
      cancelText: text.cancelButton,
      onOk: () => {
        run(() =>
          api.delete(`pending-data/${row.id}`).then(() => {
            notify({ type: "success", message: text.reviewDeleted });
          })
        );
      },
    });
  };

  // Without its form the answers cannot be shown
  const isFormMissing = (row) =>
    allForms.length > 0 && !allForms.some((f) => f.id === row.form.id);

  const toggle = (id) => {
    setExpandedKeys((prev) =>
      prev.includes(id) ? prev.filter((k) => k !== id) : [...prev, id]
    );
  };

  const columns = [
    ...reviewColumns(text),
    ...(tab === REJECTED
      ? [
          {
            title: text.reviewRejectedCol,
            key: "reviewed",
            render: (_, row) => (
              <Space direction="vertical" size={2}>
                <span>{row.reviewed_by}</span>
                <span style={{ color: "#8c8c8c" }}>{row.reviewed_at}</span>
              </Space>
            ),
          },
        ]
      : []),
    {
      title: text.reviewActionsCol,
      key: "actions",
      render: (_, row) => {
        const blocked = deciding || loading;
        const undecidable = blocked || edited[row.id] || unseen[row.id];
        return (
          // The row itself opens on click
          <Space wrap onClick={(e) => e.stopPropagation()}>
            <Button
              type="primary"
              shape="round"
              disabled={undecidable || isFormMissing(row)}
              onClick={() => decide("approve", [row.id])}
            >
              {text.approveText}
            </Button>
            {tab === PENDING && (
              <Button
                danger
                shape="round"
                disabled={undecidable}
                onClick={() => confirmDecision("reject", [row.id])}
              >
                {text.rejectText}
              </Button>
            )}
            {user?.is_superuser && (
              <Button
                danger
                type="link"
                disabled={blocked}
                onClick={() => confirmDelete(row)}
              >
                {text.deleteText}
              </Button>
            )}
            {edited[row.id] && <span>{text.reviewUnsavedEdits}</span>}
            {isFormMissing(row) && <span>{text.reviewFormMissing}</span>}
          </Space>
        );
      },
    },
    Table.EXPAND_COLUMN,
  ];

  const selectionEdited = selected.some((id) => edited[id]);
  const selectionFormMissing = rows.some(
    (row) => selected.includes(row.id) && isFormMissing(row)
  );
  const bulkDisabled =
    !selected.length ||
    selectionEdited ||
    selected.some((id) => unseen[id]) ||
    deciding ||
    loading;

  return (
    <div className="review-queue">
      <Tabs
        activeKey={tab}
        onChange={changeTab}
        items={[
          {
            key: PENDING,
            label: `${text.reviewPendingTab} (${totals[PENDING]})`,
          },
          {
            key: REJECTED,
            label: `${text.reviewRejectedTab} (${totals[REJECTED]})`,
          },
        ]}
      />
      <Space wrap style={{ marginBottom: 16 }}>
        <Input.Search
          allowClear
          placeholder={text.searchPlaceholder}
          onSearch={(search) => changeFilter({ search: search.trim() })}
          style={{ width: 220 }}
        />
        <Select
          allowClear
          showSearch
          optionFilterProp="label"
          placeholder={text.reviewFormFilter}
          onChange={(form) => changeFilter({ form })}
          options={forms
            .filter((f) => !f.content?.parent)
            .map((f) => ({ value: f.id, label: f.name }))}
          style={{ width: 220 }}
        />
        <AdministrationDropdownLocal
          onChange={(area) => changeFilter({ administration: area?.id })}
        />
      </Space>
      {skipped.length > 0 && (
        <Alert
          type="warning"
          showIcon
          closable
          onClose={() => setSkipped([])}
          style={{ marginBottom: 16 }}
          message={withCount(text.reviewSkippedTitle, skipped.length)}
          description={
            <ul style={{ marginBottom: 0 }}>
              {skipped.map(({ id, name, reason }) => (
                <li key={id}>
                  <strong>{name}</strong>: {reason}
                </li>
              ))}
            </ul>
          }
        />
      )}
      <Table
        rowKey="id"
        loading={loading}
        dataSource={rows}
        columns={columns}
        scroll={{ x: true }}
        rowSelection={{
          selectedRowKeys: selected,
          onChange: setSelected,
        }}
        pagination={{
          current: page,
          total: totals[tab],
          pageSize: PAGE_SIZE,
          showSizeChanger: false,
          onChange: (next) => {
            setSelected([]);
            setExpandedKeys([]);
            setPage(next);
          },
        }}
        onRow={(row) => ({ onClick: () => toggle(row.id) })}
        rowClassName={(row) =>
          `expandable-row ${edited[row.id] ? "row-edited" : "row-normal"}`
        }
        expandable={{
          expandedRowKeys: expandedKeys,
          expandedRowRender: (row) => (
            <PendingAnswers
              record={row}
              editable
              drafts={drafts}
              onEditedChange={onEditedChange}
              onLoadedChange={onLoadedChange}
              onSaved={refresh}
            />
          ),
          expandIcon: ({ expanded, record }) => {
            const Icon = expanded ? DownCircleOutlined : LeftCircleOutlined;
            return (
              <Button
                type="text"
                aria-label={text.reviewShowAnswers}
                aria-expanded={expanded}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(record.id);
                }}
                icon={<Icon style={{ color: "#404797", fontSize: "19px" }} />}
              />
            );
          },
        }}
      />
      <Space style={{ marginTop: 16 }}>
        <Button
          type="primary"
          shape="round"
          disabled={bulkDisabled || selectionFormMissing}
          onClick={() => confirmDecision("approve", selected)}
        >
          {text.reviewApproveSelected}
        </Button>
        {tab === PENDING && (
          <Button
            danger
            shape="round"
            disabled={bulkDisabled}
            onClick={() => confirmDecision("reject", selected)}
          >
            {text.reviewRejectSelected}
          </Button>
        )}
        {selectionEdited && <span>{text.reviewUnsavedEdits}</span>}
        {selectionFormMissing && <span>{text.reviewFormMissing}</span>}
      </Space>
    </div>
  );
};

export default ReviewQueue;
