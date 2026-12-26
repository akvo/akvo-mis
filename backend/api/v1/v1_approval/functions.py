from api.v1.v1_forms.models import Forms


def uses_simple_approval(form: Forms) -> bool:
    """Does the workspace owning this form review submissions one by one?

    Every handler that chooses between the batch workflow and simple
    approval (APR-001) asks here. It reads the form's workspace rather than
    the request's, because spreadsheet uploads run in the worker, where
    there is no request.
    """
    return bool(form.tenant_id and form.tenant.simple_approval)
