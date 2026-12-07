.. raw:: html

    <style>
      .heading {font-size: 34px; font-weight: 700;}
    </style>

.. role:: heading

:heading:`Getting Started`

Real Time Monitoring Information Systems


Prerequisite
------------

-  Docker > v19
-  Docker Compose > v2.1


Environment Setup
-----------------

Expected that PORT 5432 and 3000 are not being used by other services.

First, create your environment file from the template and adjust it as needed
(database credentials, secrets, email, and so on):

.. code:: bash

   cp env.example .env

Start
^^^^^

.. code:: bash

   ./dc.sh up -d

The frontend's ``node_modules`` live in the ``frontend-node-modules`` volume,
which Compose creates per project
(``<COMPOSE_PROJECT_NAME>_frontend-node-modules``).

**Adjusting volume permissions on Linux.** On a standard Docker Engine setup
the frontend container runs as ``root`` and installs ``node_modules`` into the
volume without trouble. On some Linux configurations — rootless Docker,
user-namespace remapping, or an SELinux-enforcing host — the container cannot
write into the freshly created (root-owned) volume, and startup fails with a
*permission denied* / ``EACCES`` error while installing dependencies. Fix the
volume ownership with a throwaway container (no ``sudo`` needed, and no poking
around ``/var/lib/docker/volumes``):

.. code:: bash

   # This project's volume: <project>_frontend-node-modules
   vol="$(./dc.sh config | sed -n 's/^name: //p')_frontend-node-modules"
   # Own the volume as your host user (fixes rootless / userns-remap setups)
   docker run --rm -v "$vol":/data alpine \
       chown -R "$(id -u):$(id -g)" /data

On an SELinux host the volume is readable but mislabeled; relabel it for
container access instead (run on the host, where ``chcon`` is available):

.. code:: bash

   # This project's volume: <project>_frontend-node-modules
   vol="$(./dc.sh config | sed -n 's/^name: //p')_frontend-node-modules"
   sudo chcon -Rt svirt_sandbox_file_t \
       "$(docker volume inspect "$vol" --format '{{.Mountpoint}}')"

Seed initial data
^^^^^^^^^^^^^^^^^

A freshly started stack has an empty database — no super admin and no forms.
Run the seeder to create them:

.. code:: bash

   ./dc.sh exec backend ./seeder.sh

The script prompts you through seeding the administration hierarchy, forms, a
super admin account, organisations, administration attributes, and optional
sample data. Without this step you cannot log in, so it is required for a
usable app.

To also run the mobile app locally, start the mobile dev
server (see the Mobile App section for details):

.. code:: bash

   ./dc-mobile.sh up -d

The app should be running at:
`localhost:3000 <http://localhost:3000>`__. Any endpoints with prefix -
``^/api/*`` is redirected to
`localhost:8000/api <http://localhost:8000/api>`__ -
``^/static-files/*`` is for worker service in
`localhost:8000 <http://localhost:8000/static-files>`__

Network Config: -
`setupProxy.js <https://github.com/akvo/akvo-mis/blob/main/frontend/src/setupProxy.js>`__
-
`mainnetwork <https://github.com/akvo/akvo-mis/blob/main/docker-compose.dev.yml#L4-L12>`__
container setup

Log
^^^

.. code:: bash

   ./dc.sh logs --follow <container_name>

Available containers: - backend - worker - frontend - mainnetwork - db - pgadmin

Stop
^^^^

.. code:: bash

   ./dc.sh stop

Teardown
^^^^^^^^

.. code:: bash

   ./dc.sh down -v
