import React from "react";
import PropTypes from "prop-types";

/** One setting: what it does on the left, how to change it on the right. */
const SettingRow = ({ icon, title, description, action, children }) => (
  <section className="setting-row">
    <div className="setting-main">
      <div className="setting-icon">{icon}</div>
      <div className="setting-text">
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
      <div className="setting-action">{action}</div>
    </div>
    {children}
  </section>
);

SettingRow.propTypes = {
  icon: PropTypes.node,
  title: PropTypes.string.isRequired,
  description: PropTypes.node,
  action: PropTypes.node,
  children: PropTypes.node,
};

export default SettingRow;
