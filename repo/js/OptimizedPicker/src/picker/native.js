export function dispose(resource) {
    if (typeof resource?.dispose === "function") resource.dispose();
    else resource?.Dispose();
}

export function disposeAll(resources) {
    let failure;
    while (resources.length) {
        try { dispose(resources.pop()); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
}

export function using(resource, action) {
    try { return action(resource); } finally { dispose(resource); }
}

export function keep(resources, resource) {
    resources.push(resource);
    return resource;
}

export function scratch({ Mat, oc }, resources, ...args) {
    const mat = keep(resources, new Mat(...args));
    return { mat, input: keep(resources, oc.InputArray.Create(mat)) };
}

export function write(oc, mat, action) {
    return using(oc.OutputArray.Create(mat), action);
}
