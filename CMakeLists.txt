cmake_minimum_required(VERSION 3.5)
project(stretch4_web_teleop)

if(NOT CMAKE_CXX_STANDARD)
  set(CMAKE_CXX_STANDARD 14)
endif()
if(CMAKE_COMPILER_IS_GNUCXX OR CMAKE_CXX_COMPILER_ID MATCHES "Clang")
  add_compile_options(-Wall -Wextra -Wpedantic)
endif()

find_package(ament_cmake REQUIRED)
find_package(ament_cmake_python REQUIRED)
find_package(geometry_msgs REQUIRED)
find_package(rosidl_default_generators REQUIRED)


#############
## Install ##
#############

ament_python_install_package(${PROJECT_NAME}_helpers)
ament_python_install_package(${PROJECT_NAME}_server)

# all install targets should use catkin DESTINATION variables
# See http://ros.org/doc/api/catkin/html/adv_user_guide/variables.html

## Mark executable scripts (Python etc.) for installation
## in contrast to setup.py, you can choose the destination
install(PROGRAMS
  nodes/compressed_image_visualizer.py
  nodes/shutdown_robot_node.py
  nodes/grasping_perception_node.py
  nodes/web_teleop_server.py
  DESTINATION lib/${PROJECT_NAME}
)

install(DIRECTORY launch
  DESTINATION share/${PROJECT_NAME}
)

install(DIRECTORY certificates
  DESTINATION share/${PROJECT_NAME}
)

install(DIRECTORY nodes
  DESTINATION share/${PROJECT_NAME}
)

install(DIRECTORY config
  DESTINATION share/${PROJECT_NAME}
)

install(DIRECTORY rviz
  DESTINATION share/${PROJECT_NAME}
)

install(FILES pyproject.toml
  DESTINATION share/${PROJECT_NAME}
)

## The stretch_web_teleop command, which runs the launch scripts in this checkout.
## Built with the installed setuptools, so that building needs no network.
## A failure only costs the shortcut, so it warns and does not fail the build.
install(CODE "
  execute_process(
    COMMAND \"${Python3_EXECUTABLE}\" -m pip install --quiet --no-deps --no-build-isolation
      --break-system-packages --disable-pip-version-check
      -e \"${CMAKE_CURRENT_SOURCE_DIR}\"
    RESULT_VARIABLE pip_result
  )
  if(NOT pip_result EQUAL 0)
    message(WARNING \"The stretch_web_teleop command was not installed. \"
      \"Run 'pip install -e .' in ${CMAKE_CURRENT_SOURCE_DIR}\")
  endif()
")

ament_package()
