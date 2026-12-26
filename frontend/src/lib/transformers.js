import moment from "moment";
import { isEqual, range, uniq } from "lodash";
import { QUESTION_TYPES } from "./constants";
import { validateDependency } from "../util/filter";

// Repeats without any answer are listed up to here, so they can be filled in
const MAX_BLANK_REPEATS = 50;

/**
 * The answers of one submission, grouped the way its form is.
 *
 * Every answer to a question of the form is shown, whatever the form says now:
 * a reviewer must not publish what they cannot see. Blank questions are kept
 * so they can be answered, except the ones whose conditions are not met: those
 * were never asked. With `answeredOnly` all blank questions are left out, for
 * an uploaded edit, which holds nothing but the changed answers.
 *
 * `id` is unique among repeats, so an edit touches one repeat only. The API
 * wants `questionId` and `index`.
 */
export const transformRawData = (
  questionGroups = [],
  answers = [],
  { answeredOnly = false } = {}
) => {
  const findAnswer = (questionId, index) =>
    answers.find((a) => a.question === questionId && (a.index || 0) === index);

  const isMet = (index) => (dependency) => {
    const { value } =
      findAnswer(dependency.id, index) || findAnswer(dependency.id, 0) || {};
    return Boolean(
      (value || value === 0) && validateDependency(dependency, value)
    );
  };

  const isAsked = (q, index) => {
    if (q.display_only) {
      return false;
    }
    if (!q.dependency?.length) {
      return true;
    }
    return q.dependency_rule?.toUpperCase() === "OR"
      ? q.dependency.some(isMet(index))
      : q.dependency.every(isMet(index));
  };

  return questionGroups
    .flatMap((qg) => {
      const ids = qg.question.map((q) => q.id);
      // Also when the group does not repeat (any more)
      const answered = answers
        .filter((a) => ids.includes(a.question))
        .map((a) => a.index || 0);
      const lastIndex = answered.reduce((last, i) => Math.max(last, i), 0);
      const indices = uniq([
        ...range(Math.min(lastIndex + 1, MAX_BLANK_REPEATS)),
        ...answered,
      ]).sort((a, b) => a - b);
      return indices.map((index) => {
        const isExtra = index > 0 && !qg.repeatable;
        const title = qg.label || qg.name;
        return {
          ...qg,
          id: `${qg.id}-${index}`,
          label: qg.repeatable || isExtra ? `${title} #${index + 1}` : title,
          question: qg.question
            .filter(
              (q) =>
                findAnswer(q.id, index) ||
                (!answeredOnly && !isExtra && isAsked(q, index))
            )
            .map((q) => {
              const answer = findAnswer(q.id, index);
              return {
                ...q,
                id: index ? `${q.id}-${index}` : q.id,
                questionId: q.id,
                index,
                value: answer?.value ?? null,
                lastValue: answer?.last_value ?? null,
                history: answer?.history || false,
              };
            }),
        };
      });
    })
    .filter((group) => group.question.length);
};

/** Answers that `transformRawData` has no question for. */
export const countHiddenAnswers = (questionGroups = [], answers = []) => {
  const ids = questionGroups.flatMap((qg) => qg.question.map((q) => q.id));
  return answers.filter((a) => !ids.includes(a.question)).length;
};

/**
 * The unsaved corrections in groups made by `transformRawData`, as
 * `PUT /form-pending-data` expects them.
 */
export const getChangedAnswers = (groups = []) =>
  groups
    .flatMap((group) => group.question)
    .filter(
      (q) => (q.newValue || q.newValue === 0) && !isEqual(q.value, q.newValue)
    )
    .map((q) => ({
      question: q.questionId,
      index: q.index,
      value:
        q.type === QUESTION_TYPES.number ? parseFloat(q.newValue) : q.newValue,
    }));

export const transformValue = (question, value, forApi = false, index = 0) => {
  // Type can be either a string or an object with type property
  const type = typeof question === "string" ? question : question?.type;
  let transformedValue = value;

  // Handle option type values
  if (type === QUESTION_TYPES.option) {
    if (forApi) {
      // For API submission - always return as array
      transformedValue = Array.isArray(value) ? value : [value];
    } else {
      // For UI display - extract first value from array if it exists
      transformedValue =
        Array.isArray(value) && value.length ? value[0] : value;
    }
  }

  // Handle geo type values
  if (type === QUESTION_TYPES.geo) {
    if (forApi && typeof value === "object") {
      // For API submission - convert {lat, lng} to array
      transformedValue = [value.lat, value.lng];
    }
    if (!forApi && Array.isArray(value) && value.length === 2) {
      // For UI display - convert array to {lat, lng} object
      const [lat, lng] = value;
      transformedValue = { lat, lng };
    }
  }

  // Handle cascade type values
  if (
    type === QUESTION_TYPES.cascade &&
    !forApi &&
    typeof question === "object" &&
    !question.extra &&
    Array.isArray(value)
  ) {
    // For UI display - take last cascaded value
    transformedValue = value.slice(-1)[0];
  }

  if (type === QUESTION_TYPES.cascade && forApi && Array.isArray(value)) {
    // For API submission - take last value from array
    transformedValue = value.slice(-1)[0];
  }

  // Handle date type values
  if (type === QUESTION_TYPES.date && typeof value === "string" && !forApi) {
    // For UI display - convert string to moment object
    transformedValue = moment(value);
  }

  // Default case - handle undefined values
  if (typeof transformedValue === "undefined" && !forApi) {
    transformedValue = "";
  }

  // For API submission, return an object with metadata
  if (forApi && typeof question === "object") {
    return {
      question: question.id,
      type:
        question?.source?.file === "administrator.sqlite"
          ? QUESTION_TYPES.administration
          : question.type,
      value: transformedValue,
      meta: question.meta,
      index: index, // Include index for repeatable questions
    };
  }

  // For UI display or when question is just a type string, return only the transformed value
  return transformedValue;
};

/**
 * Process repeatable question groups by creating instances based on response data
 */
export const processRepeatableGroup = (
  qg,
  responseData,
  validateDependency,
  QUESTION_TYPES
) => {
  const transformedGroups = [];

  // Find how many instances of each question exist
  const questionOccurrences = {};
  qg.question.forEach((q) => {
    const responses = responseData.filter((r) => r.question === q.id);
    questionOccurrences[q.id] = responses.length;
  });

  // Find the maximum count of responses for any question in this group
  const maxCount = Math.max(...Object.values(questionOccurrences), 0);

  // Create copies of the question group for each response instance
  for (let i = 0; i < maxCount; i++) {
    const questionGroupCopy = {
      ...qg,
      label: `${qg.label} #${i + 1}`,
    };

    questionGroupCopy.question = qg.question
      .filter((q) => {
        if (q?.dependency) {
          const isValid = q.dependency.some((d) => {
            const value = responseData.filter((r) => r.question === d.id)?.[i]
              ?.value;
            return validateDependency(d, value);
          });
          return isValid;
        }
        return q;
      })
      .map((q) => {
        // Get all responses for this question
        const responses = responseData.filter((r) => r.question === q.id);

        // Get the response for the current instance (i) or fallback
        let response = responses?.find((r) => r?.index === i);
        if (q?.dependency) {
          response = responses?.[i] ||
            responses?.[0] || {
              value: null,
              history: false,
            };
        }
        if (q?.type === QUESTION_TYPES.attachment) {
          response = responses.find((r) => r.value?.includes(`${q.id}-${i}`));
        }

        return {
          ...q,
          id: i > 0 ? `${q.id}-${i}` : q.id, // Add suffix for duplicate questions
          value: response?.value,
          history: response?.history || false,
          ...(typeof response?.last_value !== "undefined" && {
            lastValue: response.last_value,
          }),
        };
      });

    transformedGroups.push(questionGroupCopy);
  }

  return transformedGroups;
};

/**
 * Process non-repeatable question groups
 */
export const processNonRepeatableGroup = (qg, responseData) => {
  return {
    ...qg,
    question: qg.question.flatMap((q) =>
      responseData
        .filter((r) => r.question === q.id)
        .map((d, dx) => ({
          ...q,
          id: dx ? `${q.id}-${dx}` : q.id,
          value: d?.value,
          history: d?.history || false,
          ...(typeof d?.last_value !== "undefined" && {
            lastValue: d.last_value,
          }),
        }))
    ),
  };
};

/**
 * Transform API response data into the format expected by detail components
 */
export const transformDetailData = (
  responseData,
  questionGroups,
  validateDependency,
  QUESTION_TYPES
) => {
  const transformedData = [];

  questionGroups?.forEach((qg) => {
    if (qg?.repeatable) {
      // Process repeatable groups
      const repeatableGroups = processRepeatableGroup(
        qg,
        responseData,
        validateDependency,
        QUESTION_TYPES
      );
      transformedData.push(...repeatableGroups);
    } else {
      // Process non-repeatable groups
      const nonRepeatableGroup = processNonRepeatableGroup(qg, responseData);
      transformedData.push(nonRepeatableGroup);
    }
  });

  return transformedData;
};
